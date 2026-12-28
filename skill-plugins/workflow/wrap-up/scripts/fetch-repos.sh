#!/bin/bash
exec python3 "$(dirname "$0")/fetch_repos.py" "$@"
