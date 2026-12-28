#!/bin/bash
# Check the complete running list as well as the launch count.
set -euo pipefail
lib="$(cd "$(dirname "$0")" && pwd)"
jq -en -L "$lib" '
  include "background-launches";
  def call($id; $name; $input):
    {type:"assistant",message:{content:[{type:"tool_use",id:$id,name:$name,input:$input}]}};
  def result($id; $text; $failed):
    {type:"user",message:{content:[{type:"tool_result",tool_use_id:$id,content:$text,is_error:$failed}]}};
  def status($state):
    {type:"attachment",attachment:{type:"task_status",taskId:"job",status:$state}};
  def check($label; $expected):
    background_launches(7200) as $actual
    | if $actual == $expected then $label else error([$label,$actual]|tostring) end;
  [call("start"; "Agent"; {description:"fixture"}),
   result("start"; "Async agent launched. agentId: job"; false)] as $launch
  | {launched:1,running:[{id:"start",name:"Agent",command:"fixture",task:"job"}]} as $active
  | {launched:1,running:[]} as $done
  | ($launch | check("async agent"; $active)),
    ($launch + [status("completed")] | check("completed"; $done)),
    ($launch + [status("failed"),status("running")] | check("latest status"; $active)),
    ($launch + [call("stop"; "KillShell"; {shell_id:"job"}),result("stop"; ""; false)]
      | check("KillShell"; $done)),
    ($launch + [call("stop"; "KillBash"; {bash_id:"job"}),result("stop"; ""; false)]
      | check("KillBash"; $done)),
    ($launch + [call("stop"; "KillShell"; {shell_id:"job"}),result("stop"; ""; true)]
      | check("failed stop"; $active)),
    ([$launch[0],result("start"; "Async agent launched. agentId: job"; true)]
      | check("failed launch"; {launched:0,running:[]}))
'
