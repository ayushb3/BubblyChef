#!/usr/bin/env bash
WT=$1; H=/home/user/harness; N=$(basename $WT | tr -c 'a-z0-9\n' _); cd $WT; scripts/dev/stack.sh down; kill $(cat $H/$N.pid) 2>/dev/null; rm -f $H/$N.pid
