# The rows of a session file that hold a turn (issue 2524).
#
# Use: jq -L <hook lib dir> ... 'include "transcript-rows"; ...'
#
# Claude Code also writes copies of messages as `api-request-blob` rows, so a
# reader of any row with `.message.content` sees one call twice. Read only
# `user` and `assistant` rows. A row with no type is read too: some hosts and
# fixtures write none.
def turn_row: .type == null or .type == "user" or .type == "assistant";
def blocks: select(turn_row) | .message.content? | arrays | .[] | objects;
