set -e
cd /tmp/opencode/hivv-keys
git add -A
git commit -q -F msg.txt
rm -f msg.txt
git log --oneline -1
git push origin feature/hivv-keys 2>&1 | tail -2
