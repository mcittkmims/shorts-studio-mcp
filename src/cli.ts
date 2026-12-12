#!/usr/bin/env node
// Standalone CLI runner for Shorts Studio MCP tools.
// Usage:
//   node dist/cli.js --list
//   node dist/cli.js <tool_name> '<json_args>'
//   node dist/cli.js <tool_name> --file <args.json>
import fs from "node:fs";
import { callStudioTool, hasStudioTool, studioToolInfos } from "./tools.js";

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
    console.log("Usage:");
    console.log("  node scripts/studio.mjs --list");
    console.log("  node scripts/studio.mjs <tool_name> '[json_args]'");
    console.log("  node scripts/studio.mjs <tool_name> --file <args.json>");
    process.exit(0);
  }

  if (args[0] === "--list") {
    console.log(
      JSON.stringify(
        studioToolInfos.map((t) => ({ name: t.name, description: t.description })),
        null,
        2,
      ),
    );
    return;
  }

  const toolName = args[0];
  if (!hasStudioTool(toolName)) {
    console.error(`Unknown studio tool '${toolName}'. Run --list to see available tools.`);
    process.exit(1);
  }

  let parsedArgs: Record<string, unknown> = {};
  if (args[1] === "--file" && args[2]) {
    parsedArgs = JSON.parse(fs.readFileSync(args[2], "utf8")) as Record<string, unknown>;
  } else if (args[1]) {
    parsedArgs = JSON.parse(args[1]) as Record<string, unknown>;
  }

  const result = await callStudioTool(toolName, parsedArgs);
  console.log(JSON.stringify(result, null, 2));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
