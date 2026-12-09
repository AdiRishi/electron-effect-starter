# Docs

These pages describe the rules that keep the starter's core working. Read the one that matches your change.

| Page                                          | Read it when                                                                                          |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| [Architecture](./architecture.md)             | You need to know which process does what, what crosses each boundary, or where state lives.           |
| [Effect services](./effect-services.md)       | You write a service, an error, a layer or a test layer, or a lint or type diagnostic stops you.       |
| [Connection runtime](./connection-runtime.md) | You touch `packages/client-runtime`, add a stream, or change how a write reaches the UI.              |
| [Auth](./auth.md)                             | You add an RPC method or HTTP endpoint, change scopes, or change how a client signs in.               |
| [Testing](./testing.md)                       | You write or review a test.                                                                           |
| [Development](./development.md)               | You run the app, debug the desktop renderer, add an RPC method or a migration, or rename the project. |
| [Release](./release.md)                       | You cut a release, set up signing, or change auto-update.                                             |
| [Observability](./observability.md)           | You need to see what a request did, read a trace file, or send traces to a collector.                 |
