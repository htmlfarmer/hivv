#!/usr/bin/env bash
# deploy.sh — bring the LIVE gateway tree (/var/www/vhosts/hivv.org) up to
# date from canonical hivv and restart safely.
#
# The only supported way to change production:
#   commit → push to hivv (from ANY machine) → run this on the gateway box.
# Never edit this tree by hand — see MOVES.md / CONTRIBUTING.md.
#
# Order: rails → ONE-DEPLOY-AT-A-TIME LOCK → fetch → merge --ff-only → new
#        migrations → deps if changed → pm2 restart → health poll → pytest
#        gate. A red test gate or a dead health check ROLLS BACK automatically
#        (the tree was clean, so reset --hard is exact — and rail 4 is what
#        keeps it clean: without a lock a second deploy can capture an old
#        old_sha, then roll back over the first one's GREEN merge, leaving
#        .hivv-production naming a commit that is no longer running).
#        Migrations are forward-only and NOT reverted.
#
# Usage: scripts/deploy.sh [--dry-run] [--fast]
#   --dry-run  show incoming commits and the plan; change nothing
#   --fast     skip the pytest gate (health check still runs)
set -euo pipefail
# Absolute path to THIS script, captured before the cd — after it a relative
# `$0` may no longer resolve, and the post-merge re-exec needs a path that does.
case "$0" in
  /*) SELF="$0" ;;
  *)  SELF="$(pwd)/$0" ;;
esac
cd "$(dirname "$0")/.."

DRY=0 FAST=0
for a in "$@"; do
  case "$a" in
    --dry-run) DRY=1 ;;
    --fast) FAST=1 ;;
    # Print the whole header comment — structurally, so growing the header
    # (rail 4 did) can never push the Usage lines out of range again.
    -h|--help) awk 'NR==1{next} /^set -euo/{exit} {print}' "$0"; exit 0 ;;
    *) echo "deploy: unknown option: $a (see --help)" >&2; exit 2 ;;
  esac
done

# ── a RESUME: we re-exec'd ourselves after the merge replaced this file ─────
# The lock is already ours (exec keeps the PID, so the pid file still names
# us) and old_sha was captured BEFORE that merge — re-capturing it here would
# hand rollback the POST-merge sha, which has nothing left to revert.
if [ "${_HIVV_DEPLOY_RESUME:-}" = 1 ]; then
  RESUME=1
  old_sha="${_HIVV_DEPLOY_OLD_SHA:?deploy: resumed without old_sha}"
  unset _HIVV_DEPLOY_RESUME _HIVV_DEPLOY_OLD_SHA
else
  RESUME=0
fi

# ── rail 1: only canonical hivv deploys here ────────────────────────────────
# The '.git' suffix keeps a stale hivvz origin AND the hivv.org URL out.
origin_url=$(git remote get-url origin 2>/dev/null || true)
case "$origin_url" in
  *htmlfarmer/hivv.git*) ;;
  *)
    echo "deploy: REFUSED — origin is '$origin_url', not htmlfarmer/hivv.git." >&2
    echo "  Production only deploys from the canonical repo. Fix:" >&2
    echo "    git remote set-url origin git@github.com:htmlfarmer/hivv.git" >&2
    exit 1 ;;
esac

# ── rail 2: never ship code that was never published ────────────────────────
# This rule used to be literal — HEAD must be `main` — and it refused even
# when satisfying it was IMPOSSIBLE. git allows only ONE worktree per branch,
# so while another worktree held `main` (routine here: a session working on
# main), production could not check it out, and the ONLY sanctioned deploy
# path went dead — with a clean tree already byte-identical to origin/main
# (found 2026-11-28).
#
# The guarantee worth keeping is "production never runs unpublished code".
# That is rail 3 (clean tree) plus the `ahead == 0` check below; because
# ahead == 0 makes HEAD an ANCESTOR of origin/main, the fast-forward lands
# exactly origin/main from any branch. So a non-main HEAD is a REFUSAL only
# when `main` is actually free — i.e. you simply should be on it — and a
# NOTE when some other worktree is the reason you cannot be.
branch=$(git symbolic-ref --short -q HEAD || echo DETACHED)
if [ "$branch" != main ]; then
  if git worktree list --porcelain 2>/dev/null | grep -q '^branch refs/heads/main$'; then
    echo "==> note: HEAD is '$branch' — 'main' is checked out in ANOTHER"
    echo "    worktree (git allows one checkout per branch), so production"
    echo "    cannot switch to it. Deploying anyway: the clean-tree and"
    echo "    unpublished-commit rails below still apply."
  else
    echo "deploy: REFUSED — on '$branch', production deploys from 'main'." >&2
    echo "  Merge your work to main first (see CONTRIBUTING.md)." >&2
    exit 1
  fi
fi

# ── rail 3: never deploy a dirty tree ───────────────────────────────────────
# Uncommitted work (staged OR unstaged OR untracked) means somebody is still
# building something — deploying around it would run a state no clone has.
dirty=$(git status --porcelain || true)
if [ -n "$dirty" ]; then
  n=$(printf '%s\n' "$dirty" | wc -l)
  {
    echo "deploy: REFUSED — $n uncommitted file(s) in the production tree:"
    printf '%s\n' "$dirty" | head -15 | sed 's/^/    /'
    [ "$n" -gt 15 ] && echo "    ... and $((n - 15)) more"
    echo "  Work happens in clones/worktrees; the production tree stays clean."
    echo "  Commit here (git add -A && git commit) or move the work out first."
  } >&2
  exit 1
fi

# ── rail 4: only ONE deploy at a time ──────────────────────────────────────
# Two deploys in this tree at once is how a green receipt came to name a
# commit that was NOT running (2026-12-02): deploy A fast-forwarded to
# 8def0c9, passed its gate and wrote .hivv-production — while deploy B, which
# had captured old_sha=18a0ed5 BEFORE A's merge, later failed its own gate
# and rolled back with `git reset --hard 18a0ed5`, undoing A's green deploy.
# 18a0ed5 is an ancestor of 8def0c9: HEAD went backwards under a green
# receipt, and rollback() is only exact when nothing else can move HEAD.
#
# mkdir(2) is atomic on every POSIX, so a lock DIRECTORY works without
# flock(1) — which macOS (a CI target) does not ship. The holder records its
# PID; a PID that is no longer alive means the deploy died holding the lock,
# and the next one takes over rather than wedging the box forever.
#
# Acquired AFTER the rails (they are read-only and should fail fast on their
# own) and BEFORE the first mutation (fetch/merge). The lock is gitignored so
# a stale one never trips rail 3 — that would mask the real message with
# "uncommitted files".
LOCKDIR=.deploy.lock
if [ "$RESUME" = 1 ]; then
  # Inherited from the pre-merge run: exec does not fire the EXIT trap, so
  # the lock survived the re-exec and its pid file still names US (the PID
  # is unchanged across exec). Acquiring again would refuse against ourselves.
  :
elif ! mkdir "$LOCKDIR" 2>/dev/null; then
  holder=$(cat "$LOCKDIR/pid" 2>/dev/null || true)
  if [ -z "$holder" ]; then
    # The holder may be between mkdir and writing its pid (microseconds).
    # Look once more before declaring the lock stale — a false "stale" would
    # let two deploys run at once, which is the exact bug this rail exists
    # to prevent.
    sleep 1
    holder=$(cat "$LOCKDIR/pid" 2>/dev/null || true)
  fi
  if [ -n "$holder" ] && kill -0 "$holder" 2>/dev/null; then
    {
      echo "deploy: REFUSED — another deploy is already running (pid $holder)."
      echo "  Wait for it, or inspect it: ps -p $holder -o pid,etime,cmd"
      echo "  If that process is gone the lock is stale — clear it with:"
      echo "    rm -rf $LOCKDIR"
    } >&2
    exit 1
  fi
  echo "==> stale $LOCKDIR (pid ${holder:-unknown} is gone) — taking it over."
  rm -rf "$LOCKDIR"
  mkdir "$LOCKDIR" 2>/dev/null || {
    echo "deploy: REFUSED — another deploy took the lock first." >&2
    exit 1
  }
fi
if [ "$RESUME" = 0 ]; then
  printf '%s\n' "$$" > "$LOCKDIR/pid"
fi
# Release on EVERY exit path — rollback()'s `exit 1` included, and a resumed
# run too (it inherits the lock, so this trap is what finally lets go).
# SIGKILL cannot be trapped; the PID check above is what recovers from that.
trap 'rm -rf "$LOCKDIR" 2>/dev/null || true' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# mark THIS tree as the production tree (box-local, gitignored) —
# hivv's guardian refuses commits here so nobody's scratch blocks a deploy
touch .hivv-production

echo "==> fetching hivv..."
git fetch origin --prune

ahead=$(git rev-list --count origin/main..HEAD)
if [ "$ahead" -gt 0 ]; then
  echo "deploy: REFUSED — local main has $ahead commit(s) not on hivv." >&2
  echo "  Push them first (git push origin main), or discard them" >&2
  echo "  (git reset --hard origin/main) — production runs published code only." >&2
  exit 1
fi

# ── is what is CHECKED OUT the same as what is DEPLOYED? ───────────────────
# Known Issue 7 (found 2026-11-30 shipping /track/): after a `git push` from
# this host, HEAD == origin/main, `incoming` was 0, and the script printed
# "Already up to date" and exited BEFORE the pm2 restart and the pytest gate
# — so the documented "branch → push → deploy" flow silently skipped its own
# safety net. Nothing in the output said a step had been missed.
#
# A commit being checked out is NOT the same as it being deployed. The
# box-local, gitignored .hivv-production marker records the sha that last
# survived restart → health check → test gate; "marker != HEAD" means this
# box still owes those steps. (The file used to be only `touch`ed — it
# carried no information at all, which is why this could not be detected.)
head_sha=$(git rev-parse HEAD)
deployed=$(sed -n 's/^sha=//p' .hivv-production 2>/dev/null | head -n1 || true)

incoming=$(git rev-list --count HEAD..origin/main)
if [ "$incoming" -eq 0 ]; then
  if [ "$deployed" = "$head_sha" ]; then
    echo "Already deployed: $(git rev-parse --short HEAD) — origin/main has nothing new and this box recorded the gate passing."
    echo "Mirrors refresh separately: scripts/sync-mirrors.sh"
    exit 0
  fi
  echo "==> 0 new commits, but this box last deployed ${deployed:-never}."
  echo "    $(git rev-parse --short HEAD) has no restart, health check or test gate on record — running them now."
else
  echo "==> $incoming new commit(s) incoming:"
  git log --oneline HEAD..origin/main | sed 's/^/    /'
fi

if [ "$DRY" = 1 ]; then
  echo "==> dry run — stopping before the merge."
  new_migs=$(git diff --name-only HEAD origin/main -- 'api/migrations/*.sql' || true)
  [ -n "$new_migs" ] && { echo "    new migrations would run:"; printf '%s\n' "$new_migs" | sed 's/^/      /'; }
  if git diff --name-only HEAD origin/main -- api/package.json api/package-lock.json | grep -q .; then
    echo "    dependency change detected → npm ci would run"
  fi
  echo "    then: pm2 restart → health poll → pytest gate (--fast skips)."
  exit 0
fi

# On a resume this was captured BEFORE the merge that replaced this script —
# re-capturing it here would give rollback the post-merge sha to "revert" to.
if [ "$RESUME" != 1 ]; then
  old_sha=$(git rev-parse HEAD)
fi

# Defined BEFORE the migrations run, because a migration that fails has to roll
# the CODE back too — and the fast-forward below has already moved HEAD by then.
# (Known Issue 6, closed: this used to merely WARN, so deploy reported green
# over a schema that was never applied — 034_hivv_proposals' CREATE TABLE was
# self-created by ensureSchema while its CREATE INDEX and INSERT never ran.)
rollback() {
  echo "deploy: rolling back to $old_sha..." >&2
  git reset --hard "$old_sha" >/dev/null
  pm2 restart hivv-ai-gateway >/dev/null 2>&1 || true
  # ── dial shim (user-scope service, best-effort) — SYMMETRY ────────────────
  # The forward path bounces hivv-dial after the gateway restart; rollback
  # has to do the SAME, or a failed gate reverts the gateway to old code
  # while the shim — which loads public_html/hivv-cli.py from disk at
  # spawn — keeps serving the NEW code. Half-rolled-back box. Same block,
  # same style, NON-FATAL: a box without user systemd must still be able
  # to roll back.
  if command -v systemctl >/dev/null 2>&1 \
          && systemctl --user is-enabled hivv-dial >/dev/null 2>&1; then
    if systemctl --user restart hivv-dial >/dev/null 2>&1; then
      echo "    dial service: restarted" >&2
    else
      echo "    dial service: restart FAILED (best-effort, continuing)" >&2
    fi
  else
    echo "    dial service: not present — skipped" >&2
  fi
  sleep 2
  if curl -fsS -m 3 http://localhost:3011/api/health >/dev/null 2>&1; then
    echo "deploy: rolled back — gateway healthy on the previous code." >&2
  else
    echo "deploy: ROLLBACK DID NOT RESTORE HEALTH — see: pm2 logs hivv-ai-gateway" >&2
  fi
  echo "deploy: NOTE — migrations are forward-only and were NOT reverted:" >&2
  printf '%s\n' "${new_migs:-}" | sed 's/^/    /' >&2 || true
  exit 1
}

# Checksum BEFORE the merge: if it changes, the merge replaced THIS script.
_pre_merge_cksum=$(cksum < "$SELF" 2>/dev/null || true)

echo "==> fast-forwarding to origin/main..."
git merge --ff-only origin/main

# ── did that merge just replace THIS script? ───────────────────────────────
# bash reads a script incrementally, so a merge that rewrites the file under
# us leaves the rest of this run executing the OLD code — which is why adding
# rail 4 took TWO deploys to take effect, and why a broken deploy script
# could not be hot-fixed: a deploy could never benefit from its own fix.
#
# Re-exec ONCE on the merged file, so the rails, rollback and gate that
# actually run are the ones just merged. old_sha rides along (without it
# rollback would "revert" to the post-merge sha and change nothing), exec
# keeps the PID so the lock's pid file stays valid, and exec does NOT fire
# the EXIT trap — so the lock survives and is released by the resumed run.
# A merged script that does not even parse keeps the current one running
# rather than dying mid-deploy with the merge already applied.
if [ "$RESUME" = 0 ] && [ -n "$_pre_merge_cksum" ] \
   && [ "$(cksum < "$SELF" 2>/dev/null || true)" != "$_pre_merge_cksum" ]; then
  if bash -n "$SELF" 2>/dev/null; then
    echo "==> deploy.sh changed by that merge — re-executing the new version"
    export _HIVV_DEPLOY_RESUME=1
    export _HIVV_DEPLOY_OLD_SHA="$old_sha"
    exec "$SELF" "$@"
  fi
  echo "==> deploy.sh changed by that merge but does not parse — continuing" >&2
  echo "    with the version already loaded (bash -n failed on $SELF)" >&2
fi

# ── new migrations (forward-only; applied like setup.sh applies them) ───────
new_migs=$(git diff --name-only "$old_sha" HEAD -- 'api/migrations/*.sql' || true)
if [ -n "$new_migs" ]; then
  echo "==> new migrations:"
  printf '%s\n' "$new_migs" | sed 's/^/    /'
  pw="${HIVV_DB_PASSWORD:-}"
  if [ -z "$pw" ] && [ -f .db-password ]; then pw=$(cat .db-password); fi
  if ! command -v psql >/dev/null 2>&1; then
    echo "    psql not installed — skipping (local-first mode)." >&2
  else
    # One psql, two auth paths.
    #
    # Known Issue 8 (found 2026-11-30 shipping the observatory): the guard
    # below used to skip whenever no password VARIABLE was set — and this
    # box has none, because psql connects over TRUST. So every deploy here
    # skipped its migrations and still ended in `deploy: OK`: a fully green
    # deploy with zero schema applied, which never trips the Known-6 abort
    # because the migration is never attempted. The question was never
    # "is there a password"; it is "can we connect".
    #
    # NEVER expand the password variable bare in a message either — under
    # `set -u` the message ABOUT the missing variable killed the deploy
    # after the fast-forward (feedback #420, 2026-11-29).
    psql_run() {
      if [ -n "$pw" ]; then
        PGPASSWORD="$pw" psql -h "${DB_HOST:-localhost}" -U "${DB_USER:-hivv}" \
                             -d "${DB_NAME:-hivv}" "$@"
      else
        psql -h "${DB_HOST:-localhost}" -U "${DB_USER:-hivv}" -d "${DB_NAME:-hivv}" "$@"
      fi
    }

    auth=0
    if [ -n "$pw" ]; then
      # A password is present: let the migration itself be the test, exactly
      # as before — a wrong password surfaces as MIGRATION FAILED + rollback.
      auth=1
    else
      probe=$(mktemp)
      if psql_run -c "SELECT 1" >/dev/null 2>"$probe"; then
        auth=1                      # trust auth: no password needed, and that
                                    # is a real connection, not an absence
      elif grep -qiE "could not connect to server|connection refused|server closed the connection|connection to server was lost|no such file or directory|Is the server running" "$probe"; then
        # No server at all — a clone with no PostgreSQL. Local-first: there is
        # nothing to apply to, and that is a supported configuration, not a
        # failure. Say WHICH kind of skip this is instead of blaming a
        # password the box was never given.
        echo "    no database reachable — local-first mode, skipping (nothing to apply to)." >&2
        echo "    If this box does have a database, apply them by hand:" >&2
        printf '%s\n' "$new_migs" | sed 's/^/      psql -f /' >&2
      else
        # A server IS there and we are not allowed in. Skipping here would
        # repeat Known Issue 6 in a new costume: green over a schema that
        # was never applied.
        echo "deploy: MIGRATIONS NOT APPLIED — cannot connect to the database:" >&2
        sed 's/^/      /' "$probe" >&2 || true
        echo "    Set HIVV_DB_PASSWORD (or create .db-password) and re-run." >&2
        rm -f "$probe"
        rollback
      fi
      rm -f "$probe"
    fi

    if [ "$auth" = 1 ]; then
      while IFS= read -r mig; do
        [ -n "$mig" ] || continue
        mlog=$(mktemp)
        if psql_run -f "$mig" >"$mlog" 2>&1; then
          echo "    applied: $mig"
        else
          # Known Issue 6, CLOSED: this used to warn and carry on, so deploy went
          # green over a schema that was never applied. Every migration in this
          # repo is written idempotent (IF NOT EXISTS, or DROP CONSTRAINT IF
          # EXISTS then re-ADD), so a non-zero exit means it genuinely did not
          # land — and a half-applied schema is exactly what must not ship.
          echo "deploy: MIGRATION FAILED — $mig" >&2
          sed 's/^/      /' "$mlog" >&2 || true
          rm -f "$mlog"
          rollback
        fi
        rm -f "$mlog"
      done <<< "$new_migs"
    fi
  fi
fi

# ── deps ────────────────────────────────────────────────────────────────────
if git diff --name-only "$old_sha" HEAD -- api/package.json api/package-lock.json | grep -q .; then
  echo "==> dependencies changed → npm ci"
  (cd api && npm ci --silent --no-audit --no-fund || npm install --silent --no-audit --no-fund)
fi

echo "==> restarting gateway (pm2)..."
if ! pm2 restart hivv-ai-gateway >/dev/null 2>&1; then
  echo "deploy: pm2 restart FAILED — is pm2 running? Try: ./restart.sh" >&2
  pm2 logs hivv-ai-gateway --lines 30 --nostream >&2 || true
  exit 1
fi

echo "==> waiting for health on :3011..."
healthy=0
for _ in $(seq 1 15); do
  if curl -fsS -m 3 http://localhost:3011/api/health >/dev/null 2>&1; then
    healthy=1; break
  fi
  sleep 2
done
if [ "$healthy" != 1 ]; then
  echo "deploy: HEALTH CHECK FAILED — gateway not answering after restart." >&2
  pm2 logs hivv-ai-gateway --lines 40 --nostream >&2 || true
  rollback
fi
echo "    healthy."

# ── dial shim (user-scope service, best-effort) ───────────────────────────────
# The shim loads public_html/hivv-cli.py from disk at spawn, so a shim-side
# fix sits UNLOADED until the service restarts (proven: a Nov-24 PID still
# serving after the 84a49ad deploy). NON-FATAL by design — a box without
# user systemd (CI) or without the unit must still finish the deploy.
if command -v systemctl >/dev/null 2>&1 \
        && systemctl --user is-enabled hivv-dial >/dev/null 2>&1; then
  if systemctl --user restart hivv-dial >/dev/null 2>&1; then
    echo "    dial service: restarted"
  else
    echo "    dial service: restart FAILED (best-effort, continuing)"
  fi
else
  echo "    dial service: not present — skipped"
fi

if [ "$FAST" = 1 ]; then
  echo "==> test gate SKIPPED (--fast)."
  # NO marker. `--fast` is a deliberate choice to skip the gate, so this
  # deploy has NOT survived one — and a marker written here would let the
  # next plain `deploy.sh` say "Already deployed" and skip the gate for
  # code that was never gated. The receipt must describe what happened,
  # not what was intended: a fast deploy leaves the previous gated sha in
  # place, so the next full run still owes the check.
else
  echo "==> test gate: python3 -m pytest tests/ -q"
  if ! python3 -m pytest tests/ -q; then
    echo "deploy: TESTS FAILED on the new code." >&2
    rollback
  fi

  # ── record WHAT just survived the gate ──────────────────────────────────
  # The other half of the marker block above: without it the file is a touch
  # with no content and "checked out" is indistinguishable from "deployed".
  # Written ONLY here — after restart, health AND a gate that actually ran —
  # so neither a rollback (which exits 1 earlier) nor a --fast deploy can
  # leave a green receipt behind. The file is box-local and gitignored;
  # anything already in it survives.
  _marker_tmp=$(mktemp)
  grep -v "^sha=" .hivv-production >"$_marker_tmp" 2>/dev/null || true
  printf "sha=%s\n" "$(git rev-parse HEAD)" >>"$_marker_tmp"
  mv "$_marker_tmp" .hivv-production
fi

echo "deploy: OK — now at $(git rev-parse --short HEAD) ($(git log -1 --format=%s))."
echo "Mirrors refresh separately: scripts/sync-mirrors.sh"
