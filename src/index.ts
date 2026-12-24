import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { PublicError } from '../packages/core/src/index.ts';
import { blogConfig } from './config.ts';
import { httpConfig, httpServer } from './http.ts';
import { maxBytes, serverFactory } from './service.ts';

async function main() {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length && args[0] !== '--http'))
    throw new PublicError('Usage: node src/index.ts [--http]');
  const blog = blogConfig(process.env);
  if (args[0] === '--http') {
    const config = httpConfig(process.env);
    const server = await httpServer(blog, config);
    server.on('error', () => {
      console.error('Unable to start HTTP. Check MCP_PORT.');
      process.exitCode = 1;
    });
    server.listen(config.port, '127.0.0.1', () =>
      console.error('Listening on 127.0.0.1:' + config.port),
    );
    return;
  }
  const factory = await serverFactory(blog, undefined);
  const transport = new StdioServerTransport(process.stdin, process.stdout, {
    maxBufferSize: maxBytes,
  });
  serveStdio(factory, { transport });
}

main().catch((err) => {
  console.error(err instanceof PublicError ? err.message : 'Could not start the server.');
  process.exitCode = 1;
});
