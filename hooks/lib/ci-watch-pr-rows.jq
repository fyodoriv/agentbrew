# Match gh pr checks' buckets and duplicate identities. Report the head even
# when the rollup cannot supply check rows.
def state:
  if .__typename == "StatusContext" then .state
  elif .status == "COMPLETED" then (.conclusion // "")
  else .status end;

def identity:
  if .__typename == "StatusContext" then ["status", .context]
  else ["run", .name, (.checkSuite.workflowRun.workflow.name // ""), (.checkSuite.workflowRun.event // "")] end;

def newer:
  sort_by(.startedAt // "") | reverse
  | if length > 1 and (.[0].startedAt == .[1].startedAt) then null else .[0] end;

def bucket:
  if . == "SUCCESS" then "pass"
  elif . == "SKIPPED" or . == "NEUTRAL" then "skip"
  elif . == "ERROR" or . == "FAILURE" or . == "TIMED_OUT" or . == "ACTION_REQUIRED" or . == "CANCELLED" then "fail"
  else "pending" end;

.data.repository // {} | to_entries[].value
| select(.number != null and (.headRefOid | type) == "string")
| .number as $pr | .headRefOid as $head
| (.commits.nodes[0].commit | if .oid == $head then .statusCheckRollup.contexts else null end) as $contexts
| ([$pr, $head, (if $contexts.pageInfo.hasNextPage == true then "!page" else "!head" end)] | @tsv),
  ($contexts
| select(.pageInfo.hasNextPage == false and (.nodes | type) == "array")
| .nodes
| select(all(.[];
    (.__typename == "CheckRun" and (.name | type) == "string" and .name != "") or
    (.__typename == "StatusContext" and (.context | type) == "string" and .context != "")))
| to_entries | map(.value + {index: .key})
| group_by(identity) | map(newer) | select(all(.[]; . != null))
| sort_by([(.startedAt // ""), (-.index)]) | reverse | .[]
| (.detailsUrl // .targetUrl // "") as $link | state as $state
| [$pr, $head, (.name // .context), ($state | bucket),
   (($link | capture("/job/(?<id>[0-9]+)").id) // "-"),
   (if $link == "" then "-" else $link end), $state] | @tsv)
