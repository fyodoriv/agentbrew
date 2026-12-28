#!/bin/bash
# Keep the implementation beside open-work.sh so installed skills can use it.
exec python3 "$(dirname "$0")/../skill-plugins/workflow/wrap-up/scripts/fetch_repos.py" "$@"
