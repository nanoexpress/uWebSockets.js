/* graphql-upload in front of Apollo Server: files read in a resolver, sent in any pieces; too many, too large, malformed; other requests pass */
const crypto = require('crypto');
const { ApolloServer } = require('@apollo/server');
const { expressMiddleware } = require('@as-integrations/express5');
const express = require('express');

module.exports = async (t) => {
    const { default: graphqlUploadExpress } = await import('graphql-upload/graphqlUploadExpress.mjs');
    const { default: GraphQLUpload } = await import('graphql-upload/GraphQLUpload.mjs');
    const read = async (upload) => {
        const { filename, mimetype, createReadStream } = await upload;
        const hash = crypto.createHash('sha256');
        let size = 0;
        for await (const piece of createReadStream()) {
            size += piece.length;
            hash.update(piece);
        }
        return { name: filename, type: mimetype, size, sha: hash.digest('hex').slice(0, 16) };
    };
    const server = new ApolloServer({
        typeDefs: `scalar Upload
            type File { name: String! type: String! size: Int! sha: String! }
            type Query { hello: String! }
            type Mutation { upload(file: Upload!): File! uploadAll(files: [Upload!]!): [File!]! ignore(file: Upload!): String! }`,
        resolvers: {
            Upload: GraphQLUpload,
            Query: { hello: () => 'world' },
            Mutation: {
                upload: (_, { file }) => read(file),
                uploadAll: (_, { files }) => Promise.all(files.map(read)),
                ignore: () => 'not read',
            },
        },
        includeStacktraceInErrorResponses: false,
    });
    await server.start();
    const app = express();
    app.use(express.json());
    app.use('/graphql', graphqlUploadExpress({ maxFileSize: 100000, maxFiles: 2 }), expressMiddleware(server));
    app.use((err, req, res, next) => res.status(err.status || 500).json({ error: err.message }));
    await t.listen(app);

    const large = Buffer.alloc(90000, 'graphql upload ');
    const form = (operations, map, files) => t.multipart([
        { name: 'operations', value: typeof operations === 'string' ? operations : JSON.stringify(operations) },
        ...(map === undefined ? [] : [{ name: 'map', value: JSON.stringify(map) }]),
        ...files.map((data, i) => ({ name: String(i), filename: `file ${i}.txt`, type: 'text/plain', data })),
    ]);
    const send = ({ contentType, body }) => t.request({ method: 'POST', path: '/graphql', headers: { 'Content-Type': contentType, 'Apollo-Require-Preflight': 'true' }, body });
    const one = { query: 'mutation ($file: Upload!) { upload(file: $file) { name type size sha } }', variables: { file: null } };
    const all = { query: 'mutation ($files: [Upload!]!) { uploadAll(files: $files) { name size sha } }', variables: { files: [null, null] } };

    await t.request({ method: 'POST', path: '/graphql', headers: { 'Content-Type': 'application/json' }, body: '{"query":"{ hello }"}' });
    await send(form(one, { 0: ['variables.file'] }, ['small file']));
    await send(form(all, { 0: ['variables.files.0'], 1: ['variables.files.1'] }, [large, 'second']));
    const inPieces = form(one, { 0: ['variables.file'] }, [large]);
    await send({ ...inPieces, body: [inPieces.body.subarray(0, 300), { delay: 10 }, inPieces.body.subarray(300, 40000), { delay: 10 }, inPieces.body.subarray(40000)] });
    await send(form({ ...one, query: 'mutation ($file: Upload!) { ignore(file: $file) }' }, { 0: ['variables.file'] }, [large]));
    await send(form(one, { 0: ['variables.file'] }, [Buffer.alloc(150000, 'x')]));
    await send(form(all, { 0: ['variables.files.0'], 1: ['variables.files.1'], 2: ['variables.files.2'] }, ['a', 'b', 'c']));
    await send(form('{not json', {}, []));
    await send(form(one, undefined, []));
    await send(form(one, { 0: ['variables.file'] }, []));
};
