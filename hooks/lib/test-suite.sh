#!/bin/bash
# Shared by block-local-tests and background-suite-fail-fast.
# Pass the output of _strip_text to _has_test_run.

# Quoted text is data, not a command: drop heredoc bodies and replace each
# quoted string with Q. The string after `bash -c`, `sh -c`, `eval` or
# `npx -c`/`npm exec -c` runs as a command, so it moves to its own line at
# the end. Quoted words that look like a path stay, so `cd "~/x/agentbrew"`
# still names its folder.
_strip_text() {
  SUITE_NESTED_ONLY="${1:-}" perl -0777 -pe '
    my @extra;
    s/<<-?\s*(["\x27]?)(\w+)\1([^\n]*\n)(?:.*?\n)??[ \t]*\2[ \t]*$/ $3/gms;
    s/\b(?:ba|z|da)?sh[ \t]+(?:-\w+[ \t]+)*-\w*c\w*[ \t]+("(?:[^"\\]|\\.)*"|\x27[^\x27]*\x27)/
      my $q = $1; push @extra, substr($q, 1, -1); "sh -c Q"/gse;
    s/\b((?:npx|bunx|(?:npm|pnpm)(?:[ \t]+(?:--prefix|-w|--workspace|-C|--dir|--filter|-F|--loglevel)[ \t]+[^\s;&|]+|[ \t]+-[^\s;&|]+)*[ \t]+(?:exec|x|dlx))(?:[ \t]+-[^\s;&|]+)*?[ \t])(?:-c|--call)[ \t=]+("(?:[^"\\]|\\.)*"|\x27[^\x27]*\x27)/
      my ($p, $q) = ($1, $2); push @extra, substr($q, 1, -1); "${p}-c Q"/gse;
    s/\beval[ \t]+("(?:[^"\\]|\\.)*"|\x27[^\x27]*\x27)/
      my $q = $1; push @extra, substr($q, 1, -1); "eval Q"/gse;
    s/("(?:[^"\\]|\\.)*"|\x27[^\x27]*\x27)/
      my $in = substr($1, 1, -1);
      $in =~ m{^[\w.~\x2f\$-]*\x2f[\w.~\x2f\$-]*$} ? $in : length($in) ? "Q" : ""/gse;
    s/\$\(([^()]*)\)/push @extra, $1; "S"/ge;
    s/`([^`]*)`/push @extra, $1; "S"/ge;
    # The background hook already parsed the outer command.
    $_ = "" if $ENV{SUITE_NESTED_ONLY} eq "--nested";
    $_ .= join("", map { "\n$_\n" } @extra);
  '
}

# True when an npm script name runs tests.
_is_test_script() {
  case "$1" in
    verify:build-pipeline) return 1 ;;
    test|test:*|t|verify|verify:*|check:oss|checkup) return 0 ;;
  esac
  return 1
}

# True when one simple command runs a test suite.
_is_test_run() {
  local -a w
  read -r -a w <<< "$1" || true
  while [ "${#w[@]}" -gt 0 ]; do
    case "${w[0]}" in
      *=*|if|while|until|then|do|else|elif|'!'|time|nohup|exec|sudo|caffeinate|eval|heavy-run|--exclusive)
        w=("${w[@]:1}") ;;
      # `command -v X` and `command -V X` only look X up.
      command) case "${w[1]:-}" in -v|-V) return 1 ;; esac
        w=("${w[@]:1}") ;;
      # `env -u NAME` and `env -C DIR` take a value word: skip it too.
      env) w=("${w[@]:1}")
        while [ "${#w[@]}" -gt 0 ] && [[ "${w[0]}" == -* ]]; do
          case "${w[0]}" in
            -u|--unset|-C|--chdir) w=("${w[@]:2}") ;;
            *) w=("${w[@]:1}") ;;
          esac
        done ;;
      nice|timeout) w=("${w[@]:1}")
        while [ "${#w[@]}" -gt 0 ] && [[ "${w[0]}" == -* || "${w[0]}" =~ ^[0-9.]+[smhd]?$ ]]; do w=("${w[@]:1}"); done ;;
      -*) w=("${w[@]:1}") ;;
      *) break ;;
    esac
  done
  [ "${#w[@]}" -gt 0 ] || return 1
  local tool="${w[0]##*/}" a
  # Each launcher recurses, leaving the resolved command for _has_test_run.
  suite="$tool ${w[*]:1}"
  case "$tool" in
    npm|pnpm|yarn)
      # Global flags (and the values of the common ones) may come first.
      w=("${w[@]:1}")
      while [ "${#w[@]}" -gt 0 ] && [[ "${w[0]}" == -* ]]; do
        case "${w[0]}" in
          --prefix|-w|--workspace|-C|--dir|--filter|-F|--loglevel|--cwd) w=("${w[@]:2}") ;;
          *) w=("${w[@]:1}") ;;
        esac
      done
      [ "${#w[@]}" -gt 0 ] || return 1
      case "${w[0]}" in
        # `npm exec X`, `npm x X` and `pnpm dlx X` start X, like npx.
        exec|x|dlx) _is_test_run "npx ${w[*]:1}"; return ;;
        test|t) return 0 ;;
        run|run-script)
          w=("${w[@]:1}")
          while [ "${#w[@]}" -gt 0 ] && [[ "${w[0]}" == -* ]]; do w=("${w[@]:1}"); done
          [ "${#w[@]}" -gt 0 ] || return 1
          _is_test_script "${w[0]}"; return ;;
      esac
      # `yarn test:all` and `pnpm verify` run the script without `run`.
      # `yarn vitest` and `pnpm vitest` start the tool, like npx.
      if [ "$tool" != npm ]; then
        _is_test_script "${w[0]}" && return 0
        _is_test_run "npx ${w[*]}"; return
      fi
      return 1 ;;
    xargs|npx|bunx)
      # A launcher: skip its own flags (and their values), then judge the
      # command it starts.
      w=("${w[@]:1}")
      while [ "${#w[@]}" -gt 0 ] && [[ "${w[0]}" == -* ]]; do
        case "$tool:${w[0]}" in
          npx:-p|npx:--package|bunx:-p|bunx:--package|xargs:-[adEIJLnPRSs]|xargs:--arg-file|xargs:--delimiter|xargs:--max-args|xargs:--max-chars|xargs:--max-procs) w=("${w[@]:2}") ;;
          # GNU `--replace` takes no separate value (`--replace=R` is one word).
          *) w=("${w[@]:1}") ;;
        esac
      done
      [ "${#w[@]}" -gt 0 ] || return 1
      _is_test_run "${w[*]}"
      return ;;
    find)
      # `find ... -exec CMD ...` starts CMD.
      local i
      for i in "${!w[@]}"; do
        case "${w[$i]}" in -exec|-execdir|-ok|-okdir)
          _is_test_run "${w[*]:$((i + 1))}" && return 0 ;;
        esac
      done
      return 1 ;;
    uv|poetry|pipenv)
      [ "${w[1]:-}" = run ] || return 1
      _is_test_run "${w[*]:2}"
      return ;;
    vitest|vitest@*)
      # A lone version or help flag, or `vitest list`, runs no tests.
      case "${w[*]:1}" in --version|-v|--help|-h|list|list\ *) return 1 ;; esac
      return 0 ;;
    pytest|jest|jest@*|bats) return 0 ;;
    python|python[0-9]*)
      [[ " ${w[*]:1} " == *" -m pytest "* ]] || return 1
      suite="${suite#* -m }"
      return 0 ;;
    cargo)
      case "${w[1]:-}" in test|nextest) return 0 ;; esac
      return 1 ;;
    playwright|bun|go)
      [ "${w[1]:-}" = test ] && return 0
      return 1 ;;
    node|tsx|ts-node)
      for a in "${w[@]:1}"; do
        case "$a" in --test|--test=*) return 0 ;; esac
      done
      return 1 ;;
    bash|sh|zsh)
      # `bash scripts/verify.sh` runs the gate.
      _is_test_run "${w[*]:1}"
      return ;;
    verify.sh|verify-changed.sh|run-hook-fixtures.sh|checkup.sh)
      return 0 ;;
  esac
  return 1
}

# An optional predicate selects suites that need action in this hook.
_has_test_run() {
  local seg suite
  # An empty {} is an xargs or find placeholder, not a brace group.
  while IFS= read -r seg; do
    [[ "$seg" =~ [^[:space:]] ]] || continue
    _is_test_run "$seg" || continue
    if [ -z "${2:-}" ] || "$2" "$seg" "$suite"; then return 0; fi
  done < <(sed 's/{}/ARG/g' <<< "$1" | tr ';&|(){}' '\n')
  return 1
}
