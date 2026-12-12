#!/bin/bash
# Builds the native macOS CoreGraphics overlay renderer and the TypeScript MCP server / CLI.
set -euo pipefail
cd "$(dirname "$0")/.."

command -v swiftc >/dev/null 2>&1 || { echo "Error: swiftc not found. Install Xcode Command Line Tools (xcode-select --install)." >&2; exit 1; }
command -v npm >/dev/null 2>&1 || { echo "Error: npm not found. Install Node.js 20+." >&2; exit 1; }

swiftc -O -swift-version 5 -module-cache-path /tmp/swift-module-cache -o native/studio-overlay native/overlay.swift
echo "native overlay renderer built (native/studio-overlay)"

npm install --silent
npm run --silent build
echo "MCP server and CLI built (dist/index.js, dist/cli.js)"
