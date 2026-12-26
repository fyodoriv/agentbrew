// Input, instruction and exact output. The answer stays outside each workspace.
export const tasks = [
  ["sort", "pear\napple\nfig", "Sort lines alphabetically.", "apple\nfig\npear"],
  ["unique", "b\na\nb\nc\na", "Remove duplicate lines, keeping first occurrences.", "b\na\nc"],
  ["rename", "red green red", "Replace every red with blue.", "blue green blue"],
  ["sum", "2\n9\n13", "Replace the file with the sum of the numbers.", "24"],
  ["filter", "# title\na\n# end\nb", "Delete lines starting with #.", "a\nb"],
  ["csv", "key,value\nx,3\ny,7", "Keep just the second CSV column including its header.", "value\n3\n7"],
  ["json", '{"live":false}', "Change live to true. Keep compact JSON.", '{"live":true}'],
  ["middle", "one\nthree", "Insert the word two on a line between one and three.", "one\ntwo\nthree"],
  [
    "function",
    "function twice(n) { return n + 2 }",
    "Fix twice by changing only the operator.",
    "function twice(n) { return n * 2 }",
  ],
  ["heading", "# Heading\ntext", "Demote the Markdown heading one level.", "## Heading\ntext"],
];
export const arms = ["default", "Bash", "Bash,Read", "Bash,Read,Edit,Write"];
export const plan = tasks.flatMap(([task], i) => arms.map((_, j) => ({ task, tools: arms[(i + j) % arms.length] })));
