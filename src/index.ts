import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createRequestFactory, describeWritePolicy } from './server.js';
import { logger } from './utils/logger.js';

serveStdio(createRequestFactory('stdio'), {
  onerror: (error) => logger.error('MCP stdio serving error', { error: error instanceof Error ? error.message : String(error) }),
});
logger.info('Dicker Data MCP server started (stdio)');
logger.info(describeWritePolicy('stdio'));
