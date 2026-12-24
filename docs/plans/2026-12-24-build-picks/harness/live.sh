#!/usr/bin/env bash
# usage: live.sh <sha>  waits (max ~9 min) until the live app reports sha, then checks both services (read-only)
S=$1
for i in $(seq 54); do B=$(curl -sS -m 10 https://bubbly-chef.vercel.app/api/health 2>&1); case "$B" in *$S*) break;; esac; sleep 10; done
echo "app: $B"
for i in $(seq 6); do A=$(curl -sS -m 15 -w ' HTTP %{http_code}' https://bubblychef-production.up.railway.app/health 2>&1); case "$A" in *"HTTP 200"*) break;; esac; sleep 10; done
echo "ai: $A"
curl -sS -m 15 -o /dev/null -w 'login page HTTP %{http_code}\n' https://bubbly-chef.vercel.app/login
case "$B" in *$S*) ;; *) echo "NOT LIVE YET"; exit 1;; esac
