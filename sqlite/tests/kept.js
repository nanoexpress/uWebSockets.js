'use strict';

/* Lines of a test in which this package differs from `bun:sqlite`, each with its reason */

const kept = [
  { line: /, proxyOfList[ ,]/, reason: 'A Proxy of an array is the list that it stands for, also for parameters with names. Bun asks it for them by name.' },
  { line: /, throwing, and nothing /, reason: 'All values are read from an object before the first one is bound: with a getter that throws the statement keeps what it had. Bun has unbound everything by then.' },
  { line: /, (proxyOfFunction|domException) /, reason: 'Refused with a TypeError like functions and errors. Bun takes it for an object with parameters by name, finds none and stores NULL.' },
  { line: / prepared again, and read when it does not compile any more /, reason: 'A statement that is prepared again takes over what SQLite compiled for the older one, which is compiled again when it is used after all. Its columnNames, columnTypes and the like then tell the schema of now, and throw when the SQL does not compile any more. Those of Bun are of the schema that it was compiled for.' },
  { line: / a buffer for each /, reason: 'Blobs of up to 8 KiB share a buffer, as what Buffer.from() returns does. To make one for each takes V8 up to twice the time that Bun takes for the whole row.' },
];

module.exports = { kept };
