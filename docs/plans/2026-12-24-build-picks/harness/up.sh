#!/usr/bin/env bash
# usage: up.sh <worktree>   Full stack from the worktree's CURRENT commit on throwaway local data. No live keys, no AI.
set -uo pipefail
WT=$1; H=/home/user/harness; N=$(basename $WT | tr -c 'a-z0-9\n' _); cd $WT
eval "$(scripts/dev/stack.sh ports)"; export FAKE_PORT=$((PORT+20000))
[ -n "${KEEP_DB:-}" ] || $H/initdb.sh db_$N $WT ${INITDB_ARGS:-}
[ -f $H/$N.pid ] && kill $(cat $H/$N.pid) 2>/dev/null; sleep .5
JWT=$($H/venv/bin/python - <<'P'
import jwt
S="local-throwaway-secret-local-throwaway-secret"
print(jwt.encode({"role":"anon","exp":4102444800},S,"HS256"),jwt.encode({"role":"service_role","exp":4102444800},S,"HS256"))
P
); set -- $JWT; ANON=$1 SVC=$2
FAKE_DSN="postgresql://postgres@127.0.0.1:54999/db_$N" nohup $H/venv/bin/python $H/fake_supabase.py >$H/$N.log 2>&1 & echo $! >$H/$N.pid
U=http://127.0.0.1:$FAKE_PORT
cat > $H/$N.env <<X
export PORT=$PORT AI_PORT=$AI_PORT FAKE_PORT=$FAKE_PORT WEB=http://127.0.0.1:$PORT AI=http://127.0.0.1:$AI_PORT FAKE=$U DB=db_$N
export PLAYWRIGHT_BASE_URL=http://127.0.0.1:$PORT AI_SERVICE_URL=http://127.0.0.1:$AI_PORT
export NEXT_PUBLIC_SUPABASE_URL=$U BUBBLY_SUPABASE_URL=$U NEXT_PUBLIC_SUPABASE_ANON_KEY=$ANON SUPABASE_SERVICE_ROLE_KEY=$SVC BUBBLY_SUPABASE_SECRET_KEY=$SVC
export BUBBLY_SUPABASE_JWT_SECRET=local-throwaway-secret-local-throwaway-secret BUBBLY_GEMINI_API_KEY= BUBBLY_OLLAMA_BASE_URL=http://127.0.0.1:1 BUBBLY_HEALTH_GENERATION_PROBE_TTL_SECONDS=0
X
. $H/$N.env; export PATH=/home/user/BubblyChef/ai-service/.venv/bin:$PATH
[ -n "${ONLY_FAKE:-}" ] && exit 0
scripts/dev/stack.sh down >/dev/null 2>&1; scripts/dev/stack.sh up
echo "env: . $H/$N.env"
