#!/usr/bin/env node
'use strict';

// stdout belongs to the protocol. Anything for a person goes to stderr.
const { serveStdio } = require('@modelcontextprotocol/server/stdio');
const { createServer } = require('../src/mcp.js');

serveStdio(() => createServer());
