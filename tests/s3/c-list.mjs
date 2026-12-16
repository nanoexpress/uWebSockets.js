/* list(): real listings, and answers made up in the server's place */
const all = {};
const KEYS = ['a.txt', 'b c.txt', 'd/1', 'd/2', 'd/e/3', 'd/e/4', 'ü/ß', 'z&<>"\'.txt', '+%/x'];
const fill = async (c) => { for (const k of KEYS) await c.write('l/' + k, k); };
const INPUTS = [undefined, null, {}, { prefix: 'l/' }, { prefix: 'l/', delimiter: '/' }, { prefix: 'l/d/', delimiter: '/' }, { prefix: 'l/', maxKeys: 2 }, { prefix: 'l/', maxKeys: 0 }, { prefix: 'l/', maxKeys: -1 }, { prefix: 'l/', maxKeys: 1e9 },
  { prefix: 'l/', maxKeys: 2.9 }, { prefix: 'l/', maxKeys: '2' }, { prefix: 'l/', maxKeys: NaN }, { prefix: 'l/', startAfter: 'l/d/1' }, { prefix: 'l/ü' }, { prefix: 'l/z&<' }, { prefix: 'l/+%' }, { prefix: 'nothing' }, { prefix: 5 }, { prefix: '' }, { prefix: null },
  { prefix: 'l/', encodingType: 'url' }, { prefix: 'l/', encodingType: 'other' }, { prefix: 'l/', fetchOwner: true }, { prefix: 'l/', fetchOwner: false }, { prefix: 'l/', fetchOwner: 0 }, { prefix: 'l/', fetchOwner: 'x' }, { prefix: 'l/', continuationToken: 'bogus' },
  { prefix: new String('l/d') }, { unknown: 1 }, 'l/', 5, true, [], () => {}, { delimiter: 'd' }, { delimiter: '' }, { prefix: 'l/', delimiter: '&' }, { continuationToken: '' }];
/* a fresh prefix of the bucket is not possible for inputs without one: the bucket holds what this file wrote */
for (const [i, input] of INPUTS.entries()) all[`list ${i} ${typeof input === 'function' ? 'function' : JSON.stringify(input)}`] = async (x) => { const c = x.client(); await fill(c); await x.take(); return c.list(input); };
for (const size of [1, 2, 4]) for (const delimiter of [undefined, '/']) all[`list pages ${size} ${delimiter}`] = async (x) => {
  const c = x.client(); await fill(c); const out = []; let token;
  do { const r = await c.list({ prefix: 'l/', maxKeys: size, delimiter, continuationToken: token }); out.push(r); token = r.nextContinuationToken; } while (token && out.length < 20);
  return out;
};
all['list options'] = async (x) => {
  const o = []; const c = x.client(); await c.write('l/a.txt', 'a.txt');
  for (const v of [[{ prefix: 'l/' }, { bucket: 'other' }], [undefined, { bucket: 'no-such-bucket' }], [undefined, { bucket: '' }], [undefined, { requestPayer: true }], [undefined, { secretAccessKey: 'wrong' }], [undefined, { accessKeyId: 'nobody' }], [undefined, { region: 'eu-x-1' }], [undefined, { partSize: 1 }]]) { try { o.push(await c.list(...v)); } catch (e) { o.push(e); } }
  return o;
};
const L = (b, tag = 'ListBucketResult') => `<?xml version="1.0" encoding="UTF-8"?><${tag} xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${b}</${tag}>`;
const K = (b) => `<Contents>${b}</Contents>`;
const DOCS = {
  empty: '', text: 'hello', html: '<html><body>x</body></html>', only: L(''), self: '<ListBucketResult/>', none: '<?xml version="1.0"?>', other: L('<Name>x</Name>', 'Other'), cut: L(K('<Key>a</Key>')).slice(0, -9), name: L('<Name>b</Name><Prefix></Prefix><Delimiter></Delimiter>'),
  trunc: L('<IsTruncated>true</IsTruncated><NextContinuationToken>t/+=</NextContinuationToken><ContinuationToken>q</ContinuationToken>'), truncbad: L('<IsTruncated>TRUE</IsTruncated>'), truncspace: L('<IsTruncated> true </IsTruncated>'),
  numbers: L('<KeyCount>12</KeyCount><MaxKeys>1000</MaxKeys>'), numbad: L('<KeyCount>abc</KeyCount><MaxKeys>-5</MaxKeys>'), numbig: L('<KeyCount>99999999999999999999</KeyCount><MaxKeys>1.5</MaxKeys>'), numspace: L('<KeyCount> 7 </KeyCount><MaxKeys>+5</MaxKeys>'),
  nokey: L(K('<Size>1</Size>')), emptykey: L(K('<Key></Key>')), key: L(K('<Key>a</Key><Size>5</Size><ETag>"x"</ETag><LastModified>2020-01-01T00:00:00.000Z</LastModified><StorageClass>STANDARD</StorageClass>')), badsize: L(K('<Key>a</Key><Size>x</Size>')), bigsize: L(K('<Key>a</Key><Size>9007199254740993</Size>')), negsize: L(K('<Key>a</Key><Size>-1</Size>')),
  entities: L(K('<Key>&lt;&gt;&amp;&quot;&apos;&#65;&#x42;&#x1F600;</Key>')), badentity: L(K('<Key>&nbsp;</Key>')), bareamp: L(K('<Key>a & b</Key>')), nul: L(K('<Key>&#0;</Key>')), ctrl: L(K('<Key>a\u0001b</Key>')), ctrlref: L(K('<Key>&#1;</Key>')), cdata: L(K('<Key><![CDATA[a<b&c]]></Key>')), comment: L('<!-- x --><Name>b</Name><!-- <Name>c</Name> -->'), incomment: L('<Name>a<!-- x -->b</Name>'),
  doctype: '<!DOCTYPE x>' + L('<Name>b</Name>'), bom: '﻿' + L('<Name>b</Name>'), crlf: L('\r\n<Name>b\r\nc</Name>\r\n'), spaces: L(K('<Key> a  b </Key>')), blankkey: L(K('<Key>  </Key>')),
  twonames: L('<Name>a</Name><Name>b</Name>'), twokeys: L(K('<Key>a</Key><Key>b</Key>')), nested: L('<Name><b>x</b></Name>'), mixed: L('<Name>a<b>x</b>c</Name>'), prefixes: L('<CommonPrefixes><Prefix>a/</Prefix></CommonPrefixes><CommonPrefixes><Prefix>b/</Prefix><Prefix>c/</Prefix></CommonPrefixes><CommonPrefixes/>'),
  owner: L(K('<Key>a</Key><Owner><ID>1</ID><DisplayName>n</DisplayName></Owner>') + K('<Key>b</Key><Owner><ID>1</ID></Owner>') + K('<Key>c</Key><Owner></Owner>') + K('<Key>d</Key><Owner><DisplayName>n</DisplayName></Owner>')),
  checksum: L(K('<Key>a</Key><ChecksumAlgorithm>CRC32</ChecksumAlgorithm><ChecksumType>FULL_OBJECT</ChecksumType>') + K('<Key>b</Key><ChecksumAlgorithm>CRC32</ChecksumAlgorithm><ChecksumAlgorithm>SHA1</ChecksumAlgorithm>')), order: L('<Contents><Size>1</Size><Key>a</Key></Contents><KeyCount>1</KeyCount><Name>late</Name>'),
  restore: L(K('<Key>a</Key><RestoreStatus><IsRestoreInProgress>false</IsRestoreInProgress><RestoreExpiryDate>2020-01-01T00:00:00.000Z</RestoreExpiryDate></RestoreStatus>')), ns: '<s3:ListBucketResult xmlns:s3="x"><s3:Name>b</s3:Name></s3:ListBucketResult>', attr: '<ListBucketResult a="1" b=\'2\'><Name q="&lt;">b</Name></ListBucketResult>', badattr: '<ListBucketResult a=1><Name>b</Name></ListBucketResult>', dupattr: '<ListBucketResult a="1" a="2"><Name>b</Name></ListBucketResult>',
  mismatch: '<ListBucketResult><Name>b</Nam></ListBucketResult>', trailing: L('') + 'x', trailingel: L('') + '<a/>', twice: L('<Name>a</Name>') + L('<Name>b</Name>'), prefixel: L('<Prefix>p</Prefix><Delimiter>/</Delimiter><StartAfter>s</StartAfter><EncodingType>url</EncodingType>'), lower: '<listbucketresult><name>x</name></listbucketresult>', deep: L('<x>'.repeat(50) + '</x>'.repeat(50) + '<Name>b</Name>'), deeper: L('<x>'.repeat(2000) + '</x>'.repeat(2000) + '<Name>b</Name>'),
  encurl: L('<EncodingType>url</EncodingType>' + K('<Key>a%20b%2Fc</Key>')), error200: '<Error><Code>C</Code><Message>M</Message></Error>'
};
for (const [n, body] of Object.entries(DOCS)) all['list doc ' + n] = async (x) => { await x.rules({ times: 1, answer: { status: 200, body } }); return x.client().list(); };
all['list doc utf8'] = async (x) => { await x.rules({ times: 1, answer: { raw: 'HTTP/1.1 200 OK\r\nContent-Length: 78\r\n\r\n<ListBucketResult><Contents><Key>a\xffb</Key></Contents></ListBucketResult>      ' } }); return x.client().list(); };
for (const status of [200, 204, 206, 301, 400, 403, 404, 500, 503]) for (const [n, body] of [['none', ''], ['text', 'plain'], ['error', '<Error><Code>C</Code><Message>M</Message></Error>'], ['codeonly', '<Error><Code>C</Code></Error>'], ['messageonly', '<?xml version="1.0"?>\n<Error><Message>M &amp; N</Message></Error>'], ['badxml', '<Error><Code>C</Code>']]) all[`list status ${status} ${n}`] = async (x) => { await x.rules({ times: 1, answer: { status, body } }); return x.client().list(); };
export default all;
