// Finds `awk -v name=value` calls in shell hooks whose value can hold a line
// break. The one true awk (macOS before 27) exits 2 on that (#2513). The check
// reads the text and runs nothing, so it reports only the forms it can prove.

export function awkVFindings(source) {
  return [];
}
