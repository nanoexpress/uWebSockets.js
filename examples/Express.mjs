/* An Express application, unchanged: only the import names this package where it named express (a
 * package manager can also resolve 'express' to it). It is served by uWS */

import express from '../dist/index.mjs';
const port = 9001;

const app = express();

app.use(express.json());

app.get('/', (req, res) => {
  res.send('Hello World!');
});

app.get('/users/:id', (req, res) => {
  res.json({ id: req.params.id, query: req.query });
});

app.post('/echo', (req, res) => {
  res.json(req.body);
});

/* A router mounted on a path */
const api = express.Router();
api.get('/status', (req, res) => {
  res.sendStatus(204);
});
app.use('/api', api);

/* An error middleware: four arguments */
app.use((err, req, res, next) => {
  res.status(err.status || 500).json({ error: err.message });
});

app.listen(port, () => {
  console.log('Listening to port ' + port);
});
