// The command for the S05 review rule. The rule itself is in hooks/lib/pr-review.mjs.
import { cli } from "../hooks/lib/pr-review.mjs";

cli(process.argv.slice(2));
