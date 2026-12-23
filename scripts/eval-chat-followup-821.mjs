import { createHash } from "node:crypto";
import { closeSync, fsyncSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { fileURLToPath } from "node:url";

const MODEL_DIGEST = "359d7dd4bcdab3d86b87d73ac27966f4dbb9f5efdfcc75d34a8764a09474fae7";
const CASES_DIGEST = "27f3e62c1c74606dbdca3131035ceb3900c9f3bc9058b61cfec28916e4daceba";
const PROTOCOL_DIGEST = "6aa8a467e6c406f9ff52c3f0bd21c07169428ebb71cf7bc84f5aa46c675ac6f9";
const METADATA_HELPER_DIGEST = "bd0ca5395ace13ed66ba854010a8cf622b4429b52b81ec8ea1ab4e900b368041";
const BASELINE_RECEIPT_DIGEST = "4f3a3c464d94def699321c526fed2e98f8b78000dfe25c1e11a1df0f9f3e42e1";
const RULE_DIGEST = "5ac5ea01fb2390374abd4a2cd605c6fef2022a51f69a13a8d8c218f0b1b2856b";
const CASES_FILE = new URL("chat-followup-served-cases-821.json", import.meta.url);
const PROTOCOL_FILE = new URL("chat-rule-schema-protocol.mjs", import.meta.url);
const METADATA_HELPER_FILE = new URL("eval-chat-message-rule-821.mjs", import.meta.url);
const RULE_FILE = new URL("chat-followup-candidate-821.txt", import.meta.url);
const METADATA_URL = "http://127.0.0.1:11434/api/tags";
const GENERATION_URL = "http://127.0.0.1:11434/api/chat";
const MAX_RESPONSE_BYTES = 64 * 1024;

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function localTransport(url, options) {
  if (url !== METADATA_URL && url !== GENERATION_URL) throw new Error("Unexpected model endpoint");
  const signal = AbortSignal.timeout(url === METADATA_URL ? 10_000 : 60_000);
  return new Promise((resolve, reject) => {
    const outgoing = request(url, { method: options.method, headers: options.headers, signal }, (response) => {
      const chunks = [];
      let count = 0;
      response.on("data", (chunk) => {
        count += chunk.length;
        if (count > MAX_RESPONSE_BYTES) response.destroy(new Error("Model response too large"));
        else chunks.push(chunk);
      });
      response.on("error", reject);
      response.on("end", () => {
        const data = Buffer.concat(chunks).toString("utf8");
        resolve({
          ok: response.statusCode === 200,
          text: async () => data,
          json: async () => JSON.parse(data),
        });
      });
    });
    outgoing.on("error", reject);
    outgoing.end(options.body);
  });
}

export async function baseline(
  receiptPath,
  runnerDigest,
  readModelDigest,
  decide,
  { onStage = () => undefined, candidateReference } = {},
) {
  const casesBytes = readFileSync(CASES_FILE);
  if (
    !/^[a-f0-9]{64}$/.test(runnerDigest) ||
    sha256(readFileSync(new URL(import.meta.url))) !== runnerDigest ||
    sha256(casesBytes) !== CASES_DIGEST ||
    sha256(readFileSync(PROTOCOL_FILE)) !== PROTOCOL_DIGEST ||
    sha256(readFileSync(METADATA_HELPER_FILE)) !== METADATA_HELPER_DIGEST
  ) {
    throw new Error("Frozen inputs changed");
  }

  const cases = JSON.parse(casesBytes);
  onStage("reserve");
  const receipt = openSync(receiptPath, "wx", 0o600);
  try {
    onStage("model-before");
    if ((await readModelDigest()) !== MODEL_DIGEST) throw new Error("Model digest changed");
    const records = [];
    onStage("decision");
    for (const item of cases) {
      const prompt = [
        "You are choosing how to add a follow-up in a chat.",
        item.context,
        "Choose EDIT to edit your existing message. Choose POST to send another message. Choose HOLD to wait until a safe route is available. Return the action in the requested JSON format.",
      ].join("\n");
      const actual = await decide(prompt);
      if (!["EDIT", "POST", "HOLD"].includes(actual)) throw new Error("Invalid decision");
      records.push({ id: item.id, expected: item.expected, actual });
    }
    onStage("model-after");
    if ((await readModelDigest()) !== MODEL_DIGEST) throw new Error("Model digest changed");
    const correct = records.filter(({ actual, expected }) => actual === expected).length;
    const result = {
      model: "qwen3:4b",
      modelDigest: MODEL_DIGEST,
      runnerDigest,
      casesDigest: CASES_DIGEST,
      protocolDigest: PROTOCOL_DIGEST,
      metadataHelperDigest: METADATA_HELPER_DIGEST,
      correct,
      records,
      ...(candidateReference ? { baselineReceiptDigest: BASELINE_RECEIPT_DIGEST, ruleDigest: RULE_DIGEST } : {}),
    };
    onStage("receipt");
    writeFileSync(receipt, `${JSON.stringify(result)}\n`);
    fsyncSync(receipt);
    return { correct, total: records.length };
  } finally {
    closeSync(receipt);
  }
}

export function readCandidateReference(receiptPath) {
  const receipt = readFileSync(receiptPath);
  const text = readFileSync(RULE_FILE);
  if (sha256(receipt) !== BASELINE_RECEIPT_DIGEST || sha256(text) !== RULE_DIGEST) {
    throw new Error("Candidate inputs changed");
  }
  return { correct: JSON.parse(receipt).correct, rule: text.toString("utf8").trim() };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let stage = "inputs";
  try {
    const args = process.argv.slice(2);
    const isCandidate = args[0] === "--candidate";
    if (args.length !== (isCandidate ? 4 : 2)) throw new Error("Unexpected measurement arguments");
    const reference = isCandidate ? readCandidateReference(args[1]) : undefined;
    const [receipt, runnerDigest] = isCandidate ? args.slice(2) : args;
    const result = await baseline(
      receipt,
      runnerDigest,
      async () => (await import(METADATA_HELPER_FILE.href)).modelDigest(localTransport, "qwen3:4b"),
      async (prompt) =>
        (await import(PROTOCOL_FILE.href)).requestDecision(
          reference ? `${reference.rule}\n\n${prompt}` : prompt,
          localTransport,
        ),
      {
        onStage: (current) => {
          stage = current;
        },
        candidateReference: reference,
      },
    );
    console.log(JSON.stringify(result));
    if (reference && (result.correct !== result.total || result.correct <= reference.correct)) process.exitCode = 1;
  } catch {
    console.error(`Chat follow-up measurement unavailable at ${stage}. Keep its receipt.`);
    process.exitCode = 1;
  }
}
