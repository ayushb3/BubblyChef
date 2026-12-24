#!/bin/bash
# usage: gates976.sh <label>
L=$1; O=/tmp/claude-0/s/596636491394/scratchpad/check-976/gates-$L; mkdir -p $O; WT=/home/user/wt/976c
PY=/home/user/BubblyChef/ai-service/.venv/bin
cd $WT/ai-service; rm -rf .mypy_cache; git rev-parse HEAD
PATH=$PY:$PATH python -c "import bubbly_chef; print(bubbly_chef.__file__)"
( env -u BUBBLY_GEMINI_API_KEY -u BUBBLY_SUPABASE_URL -u BUBBLY_SUPABASE_SECRET_KEY -u BUBBLY_SUPABASE_JWT_SECRET -u SUPABASE_SERVICE_ROLE_KEY BUBBLY_RUN_LIVE_TESTS=0 PATH=$PY:$PATH python -m pytest -q >$O/pytest.txt 2>&1; echo pytest $? $(tail -1 $O/pytest.txt) ) &
( PATH=$PY:$PATH ruff check bubbly_chef/ >$O/ruff.txt 2>&1; echo ruff $?; PATH=$PY:$PATH ./scripts/mypy_gate.sh >$O/mypy.txt 2>&1; echo mypy $? $(tail -2 $O/mypy.txt) 
cd $WT/nextjs;  npx tsc --noEmit >$O/tsc.txt 2>&1; echo tsc $?; npx eslint src >$O/eslint.txt 2>&1; echo eslint $? $(tail -3 $O/eslint.txt) ) &
( cd $WT/nextjs; npx jest --maxWorkers=2 >$O/jest.txt 2>&1; echo jest $?; grep -E '^(Tests|Test Suites|FAIL)' $O/jest.txt ) &
wait; echo DONE
