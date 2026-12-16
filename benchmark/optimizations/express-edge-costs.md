# The kinds of request that cost more than they should (`express-edge-costs`)

Area: the small answers and the request helpers of the Express layer (`src/express/`): `res.sendStatus()`, 205, 304,
`HEAD`, `res.redirect()`, `res.format()`, `req.accepts*()`, `res.type()`, signed cookies, `mergeParams`, `OPTIONS`.
With one native function, `uWS.hmac()` (`src/addon.cpp`, and `src/bun.js` for Bun), the base64 of an entity tag by a
table, and 20 more kinds of request in `tests/express/tier-up.js`, which are 91 now.

Base: the tree before this change, built apart. Engines: Node 26.15, 24.23 and 22.23, Bun 1.4.5.

## In short

A sweep over every kind of request that `tests/express/tier-up.js` has, each against the same answer of Express, to find
those that cost more than their answer explains. `res.format()` took twice the instructions of `res.send()` of the same
text, `req.accepts('json')` more than twice those of `res.json()`, and a signed cookie two and a half times. What they
had in common: the Accept header of a browser parsed anew in each request, all headers of a request made into an object
for one of them, `crypto.createHmac()` for 60 bytes, the type of `res.type('text')` looked up each time, and a base64 of
the ETag that took as long as its SHA-1. Seven rounds each, base, new and Express in turn, 32 connections, Node 26;
median (min–max):

| Kind | instructions per request | server CPU, µs per request | requests per second |
| --- | ---: | ---: | ---: |
| res.send() of text | 19,669 → 15,108 (−23 %) | 18.6 (18.0–20.9) → 15.3 (14.5–16.4) | 53,625 (47,428–55,672) → 65,323 (58,802–68,963) |
| res.json() | 18,401 → 16,996 (−8 %) | 18.3 (16.7–18.7) → 17.6 (16.8–19.1) | 54,719 (53,553–59,688) → 56,160 (52,175–59,641) |
| one signed cookie | 114,510 → 102,957 (−10 %) | 67.5 (65.6–70.8) → 64.7 (63.6–69.1) | 14,730 (14,054–15,245) → 15,528 (14,098–15,716) |
| res.format() | 41,709 → 24,269 (−42 %) | 28.7 (27.1–29.6) → 21.6 (19.8–23.0) | 34,821 (33,856–36,390) → 46,534 (43,441–50,477) |
| res.render() | 28,307 → 23,472 (−17 %) | 27.6 (26.2–32.4) → 25.6 (23.5–28.6) | 35,642 (30,853–38,182) → 39,295 (34,733–42,528) |
| content negotiation | 90,162 → 39,999 (−56 %) | 51.6 (46.5–55.8) → 28.8 (26.8–32.1) | 19,042 (17,653–21,498) → 34,700 (31,150–37,335) |
| res.sendStatus(204) | 21,701 → 17,104 (−21 %) | 20.9 (19.8–22.8) → 17.5 (17.1–18.2) | 47,573 (43,733–50,373) → 56,513 (54,575–58,269) |
| res.attachment() | 26,381 → 20,284 (−23 %) | 24.8 (23.5–28.5) → 20.7 (19.1–22.9) | 40,017 (35,052–41,521) → 48,065 (43,665–51,689) |
| OPTIONS answered by the router | 25,786 → 20,976 (−19 %) | 26.4 (24.9–29.4) → 22.3 (20.8–23.1) | 37,640 (33,795–40,297) → 44,600 (42,974–47,851) |
| HEAD | 23,870 → 19,339 (−19 %) | 23.0 (22.1–24.2) → 18.4 (17.0–20.2) | 43,522 (40,496–45,047) → 54,499 (49,458–58,922) |
| five middlewares | 19,147 → 17,754 (−7 %) | 16.4 (16.1–20.3) → 18.2 (16.5–19.1) | 60,776 (49,245–62,095) → 54,638 (52,217–60,521) |
| a router in a router, mergeParams, app.param() | 36,451 → 31,923 (−12 %) | 31.5 (29.3–35.9) → 28.6 (27.4–31.5) | 31,467 (27,818–34,178) → 34,835 (29,822–36,448) |
| morgan | 47,334 → 40,893 (−14 %) | 38.6 (35.9–40.9) → 33.1 (31.9–34.4) | 25,868 (24,475–26,761) → 30,373 (29,102–31,327) |
| not modified, res.json() | 26,531 → 23,621 (−11 %) | 22.2 (20.8–24.4) → 21.8 (20.2–26.9) | 44,940 (40,779–47,944) → 45,962 (36,279–49,242) |
| not modified, res.send() | 27,823 → 21,790 (−22 %) | 24.3 (22.1–26.4) → 19.8 (18.3–20.3) | 41,376 (37,625–45,172) → 49,519 (48,903–54,738) |
| a conditional GET of what has changed | 26,259 → 23,337 (−11 %) | 21.0 (20.3–23.1) → 20.5 (18.9–21.8) | 47,719 (43,345–49,429) → 47,831 (45,907–52,834) |
| res.sendStatus(200) | 19,676 → 15,096 (−23 %) | 19.4 (18.8–21.5) → 16.4 (15.1–17.6) | 51,339 (46,657–53,416) → 60,978 (56,958–66,357) |
| res.sendStatus(404) | 19,731 → 15,166 (−23 %) | 20.7 (19.4–21.4) → 17.1 (15.7–17.9) | 48,329 (46,275–50,255) → 57,112 (55,449–63,847) |
| res.status(205).send() | 21,157 → 16,409 (−22 %) | 21.0 (19.1–27.9) → 17.6 (17.2–19.4) | 46,516 (35,781–52,281) → 56,760 (51,873–57,887) |
| res.redirect() of a browser, a relative target | 39,381 → 24,760 (−37 %) | 30.9 (28.4–32.8) → 23.8 (23.4–25.2) | 32,344 (30,376–35,150) → 41,729 (39,524–42,795) |
| res.redirect() of a browser, an absolute target | 39,807 → 25,297 (−36 %) | 29.8 (28.8–30.9) → 24.8 (23.6–27.2) | 33,540 (32,369–34,734) → 40,360 (36,821–42,166) |
| a signed cookie set | 48,842 → 32,787 (−33 %) | 42.3 (39.5–47.2) → 24.9 (22.1–29.2) | 23,626 (20,354–25,305) → 40,107 (34,249–45,312) |
| res.format(), three types | 44,521 → 25,193 (−43 %) | 31.7 (29.1–35.2) → 24.1 (21.7–25.5) | 31,547 (27,578–34,253) → 41,299 (37,804–45,858) |
| req.accepts() | 42,148 → 21,969 (−48 %) | 36.1 (33.4–37.4) → 21.9 (21.4–27.1) | 27,713 (26,302–29,953) → 45,566 (36,863–46,459) |
| res.vary() | 21,561 → 16,916 (−22 %) | 22.6 (19.5–23.8) → 18.2 (17.4–19.0) | 43,775 (41,952–51,183) → 54,528 (51,984–57,581) |
| DELETE, res.sendStatus(204) | 28,366 → 21,910 (−23 %) | 23.2 (22.6–27.0) → 19.8 (18.5–21.9) | 43,158 (36,457–44,188) → 50,496 (45,487–54,111) |
| mergeParams | 31,078 → 26,710 (−14 %) | 26.6 (25.7–31.5) → 23.9 (22.7–27.4) | 37,444 (31,699–38,882) → 41,456 (36,146–43,998) |

The instructions are the steady measure here: the rounds of a kind lie within 0.3 to 3 % of each other for most of them
(up to 8 % for content negotiation, and for four kinds of the base one round stood out by 6 to 16 %). The machine was
shared, so CPU and rate range wider. Where the CPU ranges of base and new overlap (`res.json()`, one signed cookie,
`res.render()`, five middlewares, the router in a router, both conditional GETs with `res.json()`, 205, `mergeParams`)
the CPU alone shows no win, and the instructions do.

## The whole sweep

Every kind of request this package has a test for. Node 26, three rounds, base, new and Express 5.3.0 in turn, 32
connections; medians. Instructions in thousands per request; "over kind 0" is the new layer's count less that of
`res.send()` of a short text; CPU in µs of the server per request; "gain" is the CPU of Express over that of the layer.
Three rounds on a shared machine: read the CPU to some 10 %, and the instructions, which hardly depend on the load, first.

| # | Kind | instructions, k | over kind 0, k | Express, k | CPU | Express | gain | requests per second | Express |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | res.send() of text | 19.8 → 15.1 | 0.0 | 154.0 | 19.1 → 16.1 | 88.5 | 4.6 → 5.5 | 52,093 → 62,144 | 11,295 |
| 1 | res.json() | 18.5 → 17.0 | 1.9 | 162.5 | 20.0 → 19.3 | 92.2 | 4.6 → 4.8 | 49,968 → 51,645 | 10,794 |
| 2 | one route parameter | 21.4 → 20.0 | 4.9 | 167.8 | 23.5 → 23.5 | 98.8 | 4.2 → 4.2 | 42,468 → 42,536 | 10,118 |
| 3 | one query key, simple parser | 23.2 → 21.9 | 6.7 | 171.2 | 23.7 → 25.0 | 101.5 | 4.3 → 4.1 | 42,478 → 39,992 | 9,856 |
| 4 | one bracketed query key, extended parser | 33.0 → 31.6 | 16.5 | 215.0 | 30.9 → 30.5 | 122.8 | 4.0 → 4.0 | 32,330 → 32,737 | 8,145 |
| 5 | one array query key, extended parser | 41.1 → 39.8 | 24.6 | 229.4 | 36.5 → 35.7 | 130.3 | 3.6 → 3.6 | 27,365 → 28,011 | 7,674 |
| 6 | one flat query key, extended parser | 22.4 → 21.1 | 6.0 | 178.2 | 22.3 → 22.1 | 100.8 | 4.5 → 4.6 | 44,804 → 45,250 | 9,893 |
| 7 | one cookie read, one set | 26.1 → 24.7 | 9.5 | 181.6 | 27.1 → 26.2 | 100.1 | 3.7 → 3.8 | 36,916 → 38,340 | 9,992 |
| 8 | one signed cookie | 115.8 → 104.4 | 89.2 | 297.4 | 71.3 → 70.1 | 151.5 | 2.1 → 2.2 | 13,961 → 14,268 | 6,599 |
| 9 | express.json() | 40.4 → 38.9 | 23.7 | 252.5 | 40.2 → 39.2 | 140.9 | 3.5 → 3.6 | 24,759 → 25,387 | 7,062 |
| 10 | express.json(), a body that comes after its head | – | – | – | – | – | – | – | – |
| 11 | express.json(), and somebody listens to a body that comes after its head | – | – | – | – | – | – | – | – |
| 12 | express.urlencoded(), one key | 43.0 → 42.9 | 27.8 | 268.1 | 42.5 → 40.5 | 160.4 | 3.8 → 4.0 | 23,627 → 24,674 | 6,232 |
| 13 | express.urlencoded({ extended }), one bracketed key | 63.0 → 60.8 | 45.7 | 275.7 | 55.0 → 54.4 | 167.8 | 3.0 → 3.1 | 17,989 → 18,383 | 5,929 |
| 14 | express.text() | 37.2 → 36.0 | 20.8 | 240.6 | 36.0 → 36.7 | 132.0 | 3.7 → 3.6 | 27,505 → 27,215 | 7,574 |
| 15 | express.raw() | 37.6 → 36.2 | 21.0 | 237.6 | 36.8 → 36.5 | 137.8 | 3.7 → 3.8 | 27,341 → 27,386 | 7,257 |
| 16 | req.is() | 33.8 → 32.7 | 17.5 | 212.6 | 27.8 → 27.3 | 116.2 | 4.2 → 4.3 | 35,757 → 36,604 | 8,559 |
| 17 | express.static(), a file | 54.8 → 55.5 | 40.4 | 315.6 | 61.9 → 61.4 | 275.1 | 4.4 → 4.5 | 16,230 → 16,274 | 3,616 |
| 18 | express.static(), the index of a folder | 57.6 → 58.8 | 43.6 | 307.5 | 60.7 → 63.7 | 269.1 | 4.4 → 4.2 | 16,259 → 15,700 | 3,734 |
| 19 | express.static(), not modified | 41.6 → 41.6 | 26.4 | 236.9 | 28.1 → 29.3 | 148.6 | 5.3 → 5.1 | 34,326 → 34,134 | 6,728 |
| 20 | a route behind an express.static() that has no file for it | 34.3 → 32.9 | 17.7 | 234.3 | 31.1 → 30.5 | 170.2 | 5.5 → 5.6 | 31,810 → 31,622 | 5,866 |
| 21 | res.sendFile() | 99.8 → 101.8 | 86.6 | 335.8 | 80.4 → 85.7 | 285.4 | 3.5 → 3.3 | 12,433 → 11,607 | 3,486 |
| 22 | res.download() | 121.3 → 117.9 | 102.8 | 352.3 | 91.7 → 86.9 | 297.7 | 3.2 → 3.4 | 10,909 → 11,454 | 3,359 |
| 23 | res.redirect() | 19.3 → 17.7 | 2.6 | 118.0 | 21.8 → 18.6 | 64.4 | 3.0 → 3.5 | 45,922 → 54,120 | 15,533 |
| 24 | res.format() | 41.5 → 24.6 | 9.4 | 234.7 | 30.6 → 22.4 | 119.0 | 3.9 → 5.3 | 32,509 → 44,663 | 8,404 |
| 25 | res.jsonp() | 25.4 → 24.1 | 8.9 | 192.9 | 23.6 → 25.1 | 110.2 | 4.7 → 4.4 | 42,284 → 39,781 | 9,073 |
| 26 | res.render() | 28.3 → 23.5 | 8.4 | 155.7 | 29.4 → 26.4 | 93.5 | 3.2 → 3.5 | 33,989 → 38,111 | 10,729 |
| 27 | request fields read, response fields set | 31.1 → 30.0 | 14.8 | 221.3 | 27.3 → 26.7 | 111.9 | 4.1 → 4.2 | 36,647 → 37,655 | 8,891 |
| 28 | content negotiation | 86.7 → 41.1 | 26.0 | 302.8 | 49.3 → 27.0 | 147.8 | 3.0 → 5.5 | 20,147 → 34,885 | 6,723 |
| 29 | the fields of a proxy | 42.7 → 41.4 | 26.3 | 200.8 | 35.9 → 34.7 | 107.9 | 3.0 → 3.1 | 27,611 → 28,809 | 9,270 |
| 30 | req.range() | 22.7 → 21.5 | 6.4 | 168.6 | 22.1 → 22.8 | 96.3 | 4.4 → 4.2 | 45,031 → 43,928 | 10,326 |
| 31 | the address of a request | 22.7 → 21.2 | 6.0 | 169.2 | 21.2 → 22.5 | 96.0 | 4.5 → 4.3 | 47,202 → 44,169 | 10,471 |
| 32 | an error handler | 50.6 → 49.3 | 34.2 | 203.8 | 34.6 → 34.0 | 114.3 | 3.3 → 3.4 | 28,956 → 29,575 | 8,747 |
| 33 | the 404 of the final handler | 18.1 → 18.1 | 3.0 | 131.1 | 19.8 → 19.2 | 71.2 | 3.6 → 3.7 | 50,725 → 52,025 | 14,045 |
| 34 | res.status(404).json() | 17.7 → 16.4 | 1.3 | 150.0 | 17.2 → 18.2 | 88.8 | 5.2 → 4.9 | 58,285 → 54,420 | 11,315 |
| 35 | res.sendStatus(204) | 21.9 → 17.2 | 2.1 | 148.7 | 22.3 → 18.2 | 86.1 | 3.9 → 4.7 | 44,912 → 54,837 | 11,609 |
| 36 | res.attachment() | 26.3 → 20.3 | 5.2 | 177.4 | 24.7 → 21.7 | 101.0 | 4.1 → 4.7 | 40,423 → 46,149 | 9,951 |
| 37 | OPTIONS answered by the router | 25.8 → 20.9 | 5.8 | 111.2 | 25.4 → 21.2 | 60.7 | 2.4 → 2.9 | 39,167 → 46,915 | 16,483 |
| 38 | HEAD | 23.8 → 19.3 | 4.2 | 140.7 | 21.4 → 19.4 | 81.0 | 3.8 → 4.2 | 46,730 → 51,156 | 12,283 |
| 39 | two res.write() and res.end() | 12.9 → 12.9 | −2.2 | 109.5 | 14.5 → 14.0 | 58.7 | 4.1 → 4.2 | 68,988 → 71,510 | 17,026 |
| 40 | five middlewares | 19.2 → 17.4 | 2.3 | 158.1 | 17.7 → 17.6 | 88.2 | 5.0 → 5.0 | 56,499 → 56,182 | 11,339 |
| 41 | a router in a router, mergeParams, app.param() | 36.4 → 31.9 | 16.7 | 201.3 | 31.7 → 28.1 | 107.7 | 3.4 → 3.8 | 31,546 → 35,616 | 9,288 |
| 42 | a RegExp route | 24.2 → 22.8 | 7.7 | 162.1 | 23.4 → 24.4 | 91.7 | 3.9 → 3.8 | 42,520 → 41,033 | 10,850 |
| 43 | a wildcard route | 25.2 → 23.8 | 8.7 | 169.2 | 25.1 → 25.3 | 95.5 | 3.8 → 3.8 | 40,014 → 39,295 | 10,465 |
| 44 | an optional segment | 20.2 → 18.8 | 3.7 | 152.3 | 20.8 → 20.9 | 84.8 | 4.1 → 4.1 | 47,777 → 47,713 | 11,785 |
| 45 | morgan | 45.8 → 41.0 | 25.9 | 205.9 | 35.6 → 33.2 | 111.5 | 3.1 → 3.4 | 28,102 → 30,096 | 8,927 |
| 46 | thirteen fields set and one removed, as helmet() does it | 19.7 → 18.3 | 3.2 | 216.1 | 18.3 → 18.6 | 104.7 | 5.7 → 5.6 | 54,588 → 53,768 | 9,547 |
| 47 | a field of another value on each response in front of them | 23.1 → 21.7 | 6.6 | 207.0 | 20.3 → 22.0 | 99.2 | 4.9 → 4.5 | 49,201 → 44,919 | 10,025 |
| 48 | three cookies set | 30.7 → 29.2 | 14.0 | 185.8 | 25.9 → 24.5 | 98.3 | 3.8 → 4.0 | 37,977 → 40,832 | 10,174 |
| 49 | listeners of "finish" and "close" that read the headers | 29.7 → 28.4 | 13.3 | 165.8 | 25.4 → 24.9 | 90.0 | 3.5 → 3.6 | 39,197 → 40,068 | 11,113 |
| 50 | res.end() and res.writeHead() replaced | 20.7 → 19.3 | 4.2 | 148.8 | 18.7 → 20.0 | 82.4 | 4.4 → 4.1 | 52,524 → 49,708 | 12,182 |
| 51 | one field of req.headers | 23.4 → 22.1 | 6.9 | 169.8 | 20.1 → 21.3 | 90.9 | 4.5 → 4.3 | 49,489 → 46,745 | 10,945 |
| 52 | req.headers of a request with a field that comes twice | 23.2 → 21.9 | 6.7 | 164.1 | 18.6 → 21.4 | 90.6 | 4.9 → 4.2 | 53,837 → 46,761 | 10,762 |
| 53 | req.ip | 19.0 → 17.5 | 2.4 | 164.2 | 18.8 → 17.7 | 87.2 | 4.6 → 4.9 | 52,637 → 56,382 | 11,472 |
| 54 | express.json() and express.urlencoded() in front of a GET | 19.7 → 18.2 | 3.1 | 167.7 | 17.8 → 18.8 | 90.5 | 5.1 → 4.8 | 55,799 → 53,290 | 11,044 |
| 55 | req.headers, and an answer once the handler has returned | 25.5 → 24.3 | 9.1 | 154.0 | 15.5 → 16.2 | 68.1 | 4.4 → 4.2 | 64,333 → 55,330 | 14,678 |
| 56 | an answer once the handler has returned, to a body that nobody reads | 45.6 → 45.1 | 29.9 | 156.7 | 26.5 → 28.1 | 72.6 | 2.7 → 2.6 | 36,169 → 35,420 | 13,572 |
| 57 | res.addTrailers() | 14.2 → 14.2 | −0.9 | 107.8 | 14.2 → 14.9 | 55.8 | 3.9 → 3.7 | 70,494 → 67,353 | 17,914 |
| 58 | res.send() of a Buffer of 128 kB | 1591.3 → 1585.3 | 1570.2 | 1720.5 | 222.7 → 219.4 | 288.8 | 1.3 → 1.3 | 4,490 → 4,580 | 3,479 |
| 59 | express.validate() | 42.6 → 41.2 | 26.1 | 249.1 | 41.2 → 40.9 | 133.9 | 3.2 → 3.3 | 24,264 → 24,432 | 7,468 |
| 60 | express.validate(), a body that fails | 130.4 → 128.8 | 113.7 | 301.3 | 81.1 → 80.7 | 155.6 | 1.9 → 1.9 | 12,322 → 12,387 | 6,413 |
| 61 | express.compression(), a body in one piece | 171.4 → 170.5 | 155.4 | 643.0 | 62.4 → 62.9 | 371.2 | 5.9 → 5.9 | 16,022 → 15,905 | 2,694 |
| 62 | express.compression(), a longer body, on libuv's pool | 648.5 → 646.0 | 630.9 | 1215.9 | 151.3 → 144.2 | 587.2 | 3.9 → 4.1 | 6,610 → 6,932 | 1,703 |
| 63 | express.compression(), a body in parts | 259.5 → 250.8 | 235.7 | 526.8 | 293.8 → 284.1 | 424.4 | 1.4 → 1.5 | 3,395 → 3,515 | 2,356 |
| 64 | express.compression(), not asked for, behind morgan | 93.3 → 91.4 | 76.3 | 330.5 | 49.8 → 48.7 | 160.5 | 3.2 → 3.3 | 19,973 → 20,416 | 6,231 |
| 65 | res.sendFile() with cache | 101.3 → 103.5 | 88.4 | 321.4 | 79.2 → 81.8 | 269.5 | 3.4 → 3.3 | 12,560 → 12,276 | 3,729 |
| 66 | express.static() with cache, not modified | 40.9 → 40.8 | 25.7 | 230.2 | 28.0 → 27.2 | 138.9 | 5.0 → 5.1 | 35,635 → 36,569 | 7,200 |
| 67 | express.static() with precompressed | 87.1 → 88.4 | 73.2 | 315.0 | 75.4 → 76.8 | 260.6 | 3.5 → 3.4 | 13,190 → 12,891 | 3,857 |
| 68 | express.static() with precompressed, no such file | 94.5 → 94.3 | 79.2 | 311.4 | 80.2 → 80.1 | 263.3 | 3.3 → 3.3 | 12,407 → 12,425 | 3,798 |
| 69 | express.fastETag | 16.0 → 15.9 | 0.7 | 160.9 | 16.9 → 18.1 | 90.7 | 5.4 → 5.0 | 59,342 → 55,102 | 11,021 |
| 70 | one query key of several characters, simple parser | 23.7 → 22.4 | 7.3 | 177.6 | 23.1 → 22.7 | 99.8 | 4.3 → 4.4 | 43,262 → 43,041 | 10,020 |
| 71 | not modified, res.json() | 26.5 → 23.6 | 8.5 | 165.0 | 21.3 → 20.2 | 88.7 | 4.2 → 4.4 | 46,868 → 49,820 | 11,279 |
| 72 | not modified, res.send() | 27.8 → 21.8 | 6.7 | 161.4 | 23.7 → 19.0 | 86.2 | 3.6 → 4.5 | 42,182 → 52,361 | 11,548 |
| 73 | a conditional GET of what has changed | 26.3 → 23.4 | 8.3 | 171.3 | 21.3 → 20.8 | 92.8 | 4.4 → 4.5 | 46,858 → 48,044 | 10,768 |
| 74 | HEAD, res.json() | 22.6 → 21.3 | 6.1 | 144.4 | 21.0 → 19.7 | 80.2 | 3.8 → 4.1 | 47,630 → 50,517 | 12,405 |
| 75 | res.sendStatus(200) | 19.6 → 15.1 | −0.0 | 148.4 | 18.5 → 15.2 | 81.7 | 4.4 → 5.4 | 54,162 → 65,622 | 12,244 |
| 76 | res.sendStatus(404) | 19.7 → 15.2 | 0.0 | 145.3 | 20.2 → 16.3 | 80.6 | 4.0 → 4.9 | 48,512 → 61,325 | 12,399 |
| 77 | res.status(204).end() | 10.9 → 10.8 | −4.3 | 80.3 | 13.7 → 13.1 | 44.4 | 3.2 → 3.4 | 73,337 → 76,355 | 22,509 |
| 78 | res.status(204).send() | 12.0 → 12.0 | −3.1 | 92.5 | 14.1 → 13.9 | 49.9 | 3.5 → 3.6 | 71,500 → 71,078 | 20,059 |
| 79 | res.status(205).send() | 21.1 → 16.4 | 1.2 | 130.7 | 19.8 → 16.1 | 72.7 | 3.7 → 4.5 | 50,416 → 62,329 | 13,753 |
| 80 | res.redirect() of a browser, a relative target | 39.4 → 24.7 | 9.5 | 173.1 | 27.9 → 23.5 | 87.0 | 3.1 → 3.7 | 35,678 → 42,350 | 11,431 |
| 81 | res.redirect() of a browser, an absolute target | 39.7 → 25.2 | 10.1 | 177.5 | 28.3 → 22.4 | 88.1 | 3.1 → 3.9 | 35,379 → 44,721 | 11,360 |
| 82 | a signed cookie set | 49.9 → 32.8 | 17.7 | 194.7 | 43.3 → 26.8 | 108.9 | 2.5 → 4.1 | 23,104 → 37,248 | 9,178 |
| 83 | a signed cookie read | 86.8 → 85.8 | 70.7 | 255.6 | 62.4 → 63.7 | 139.5 | 2.2 → 2.2 | 16,034 → 15,696 | 7,169 |
| 84 | res.format(), three types | 44.3 → 25.5 | 10.4 | 247.5 | 31.5 → 22.7 | 122.2 | 3.9 → 5.4 | 31,626 → 43,965 | 8,183 |
| 85 | req.accepts() | 42.1 → 21.8 | 6.6 | 210.6 | 36.1 → 20.1 | 111.5 | 3.1 → 5.5 | 27,726 → 49,897 | 8,925 |
| 86 | res.vary() | 21.6 → 16.9 | 1.8 | 169.5 | 21.6 → 17.4 | 95.4 | 4.4 → 5.5 | 46,311 → 57,427 | 10,480 |
| 87 | a route three routers deep | 23.9 → 22.5 | 7.4 | 176.6 | 21.1 → 21.4 | 96.1 | 4.6 → 4.5 | 47,377 → 46,844 | 10,406 |
| 88 | app.param() | 21.7 → 20.2 | 5.0 | 169.5 | 23.2 → 21.2 | 99.2 | 4.3 → 4.7 | 43,015 → 47,222 | 10,032 |
| 89 | DELETE, res.sendStatus(204) | 28.4 → 22.0 | 6.9 | 153.4 | 26.9 → 20.3 | 87.7 | 3.3 → 4.3 | 37,153 → 49,359 | 11,404 |
| 90 | mergeParams | 31.1 → 26.7 | 11.6 | 184.0 | 26.9 → 26.7 | 97.9 | 3.6 → 3.7 | 37,165 → 37,494 | 10,214 |

Kinds 10 and 11 have a body that comes after its head, which this load generator does not send: they are measured in
[express-body-after-head.md](express-body-after-head.md).

Five kinds that answer a file (17, 18, 21, 65, 67) look 1 to 2 % dearer here. Fifteen rounds of each, base and new in
turn, gave +1.2 %, −0.3 %, −0.6 %, −0.5 % and 0.0 % in the
medians. The rounds of such a kind differ by 10 % among themselves (those of `express.static()` of a file lie between
50,510 and 55,572 instructions for the base and between 49,972 and 55,087 for the new tree), so three rounds cannot
tell 2 % there. Nothing changed for them.

Node 24 and 22, the kinds of the first table, three rounds; instructions, then CPU in µs:

| Kind | Node 24: instructions | CPU | Express | Node 22: instructions | CPU |
| --- | ---: | ---: | ---: | ---: | ---: |
| res.send() of text | 20,609 → 15,596 (−24 %) | 21.7 → 17.0 | 86.7 | 20,462 → 15,345 (−25 %) | 20.7 → 17.1 |
| res.json() | 20,338 → 18,992 (−7 %) | 19.8 → 18.7 | 92.0 | 19,980 → 18,613 (−7 %) | 20.5 → 20.9 |
| one signed cookie | 109,973 → 92,440 (−16 %) | 72.7 → 65.8 | 151.2 | 101,162 → 89,476 (−12 %) | 68.7 → 66.3 |
| res.format() | 40,099 → 25,323 (−37 %) | 30.4 → 23.4 | 120.4 | 39,885 → 25,048 (−37 %) | 31.1 → 22.7 |
| res.render() | 28,547 → 23,628 (−17 %) | 29.3 → 24.6 | 92.5 | 30,230 → 25,300 (−16 %) | 31.8 → 26.8 |
| content negotiation | 79,210 → 39,297 (−50 %) | 45.4 → 27.1 | 143.7 | 75,423 → 38,278 (−49 %) | 46.2 → 28.5 |
| res.sendStatus(204) | 22,789 → 17,833 (−22 %) | 21.6 → 18.0 | 88.1 | 22,460 → 17,345 (−23 %) | 23.1 → 19.5 |
| res.attachment() | 27,761 → 20,465 (−26 %) | 24.5 → 19.4 | 92.8 | 28,395 → 20,315 (−28 %) | 24.8 → 22.4 |
| OPTIONS answered by the router | 26,214 → 21,227 (−19 %) | 23.6 → 20.0 | 58.1 | 25,594 → 20,649 (−19 %) | 23.9 → 20.0 |
| HEAD | 24,887 → 19,936 (−20 %) | 23.8 → 18.3 | 82.5 | 24,663 → 19,676 (−20 %) | 23.0 → 19.7 |
| a router in a router, mergeParams, app.param() | 37,158 → 32,969 (−11 %) | 36.8 → 32.1 | 117.0 | 36,903 → 33,052 (−10 %) | 37.9 → 36.2 |
| morgan | 46,495 → 41,650 (−10 %) | 41.8 → 36.9 | 122.3 | 47,908 → 42,828 (−11 %) | 43.3 → 38.8 |
| not modified, res.json() | 28,787 → 25,901 (−10 %) | 26.5 → 26.6 | 104.0 | 28,129 → 25,362 (−10 %) | 26.9 → 24.0 |
| not modified, res.send() | 28,825 → 22,394 (−22 %) | 26.3 → 21.7 | 95.4 | 28,373 → 21,833 (−23 %) | 25.8 → 21.5 |
| a conditional GET of what has changed | 28,119 → 25,136 (−11 %) | 24.4 → 21.9 | 103.1 | 27,696 → 24,562 (−11 %) | 25.7 → 24.0 |
| res.sendStatus(200) | 20,616 → 15,561 (−25 %) | 22.1 → 17.1 | 96.6 | 20,448 → 15,379 (−25 %) | 21.9 → 18.6 |
| res.status(205).send() | 21,935 → 16,941 (−23 %) | 21.7 → 19.9 | 80.6 | 21,916 → 16,983 (−23 %) | 22.6 → 19.5 |
| res.redirect() of a browser, a relative target | 38,274 → 25,520 (−33 %) | 29.4 → 23.6 | 92.3 | 38,329 → 25,735 (−33 %) | 31.5 → 25.0 |
| a signed cookie set | 51,961 → 32,887 (−37 %) | 45.8 → 25.3 | 114.0 | 48,810 → 33,312 (−32 %) | 42.6 → 25.5 |
| res.format(), three types | 42,631 → 26,263 (−38 %) | 30.2 → 23.1 | 125.3 | 42,783 → 26,089 (−39 %) | 35.5 → 25.4 |
| req.accepts() | 41,580 → 23,046 (−45 %) | 37.1 → 22.6 | 117.8 | 40,034 → 22,825 (−43 %) | 40.4 → 24.1 |
| res.vary() | 22,492 → 17,386 (−23 %) | 24.1 → 17.9 | 88.6 | 22,246 → 17,038 (−23 %) | 26.6 → 18.6 |
| DELETE, res.sendStatus(204) | 29,568 → 22,531 (−24 %) | 27.0 → 20.7 | 86.7 | 29,271 → 22,629 (−23 %) | 30.1 → 23.6 |
| mergeParams | 32,090 → 28,051 (−13 %) | 29.3 → 26.8 | 103.2 | 31,834 → 28,072 (−12 %) | 33.1 → 29.4 |

(Express itself took 270 to 440 µs and 470,000 to 1,030,000 instructions per request on Node 22 in these runs, three to
four times what it takes on Node 24. That was not looked into, so no gain over it is given there.)

## What each outlier was

**The type of a name: `res.type('text')`, `res.sendStatus()`, `res.attachment()`, `res.send()` of a string.**
`res.type()` asked `mime-types` for the type of the name in every call: a lookup, a charset and a string put together,
246 ns for what is `text/plain; charset=utf-8` each time. `res.sendStatus()` calls it with `'txt'`, `res.attachment()`
with the extension, and `res.send()` of a string that has no Content-Type yet with `'html'`, as Express does. The types
of 64 names are kept now (`namedType()` in `response.js`): 14 ns. This is most of what `res.send()` of text, `HEAD`,
`res.sendStatus()`, `res.vary()`, `res.render()` and 205 gained.

**The same Accept header parsed again: `req.accepts*()`, `res.format()`, `res.redirect()`.** A client sends one Accept
header with every request, and an application offers the same few types. Both are parsed once and kept, in caches of 64
strings of at most 256 characters, which are emptied when full: a client that sends others each time costs what it did, and no
more memory than that. A string is copied before it is kept, as one cut from the headers would keep them all alive.
`accepts.type('json')` of a browser's header: 2,570 → 175 ns.

**All headers read for one: `req.accepts*()`, `req.fresh`, `OPTIONS`, `DELETE`.** The base keeps the headers of a
request as one string and makes `req.headers` of it when somebody reads them
([express-behind-middleware.md](express-behind-middleware.md)); `requestField()` of `http.js` finds one field in that
string. `req.accepts*()` asked for `req.headers` to read one field, and so did the server for the `Expect` of an
`OPTIONS` or a `DELETE`, which have no body as a rule: both take the one field now. `req.fresh`, which `res.send()` asks
of every `GET` that brings a field beginning with `if-`, needs three: `conditionsOf()` gets them in one pass over the
string, and `res.send()` asks no more than that pass before it decides how to send. (Two passes, one to see whether
`If-None-Match` or `If-Modified-Since` is among them and one for their values, took 5 % more instructions than the base
for the three conditional kinds, not 6 % fewer than the single pass does; seven rounds each.)

**Signing a cookie.** `crypto.createHmac()` makes an object, a stream and a digest for 60 bytes: 3,250 ns.
`uWS.hmac(data, key)` is one call: 1,250 ns. `res.cookie(name, value, { signed: true })` uses it for a secret that is a
string or bytes, and `node:crypto` for a `KeyObject`. Reading signed cookies goes through the npm packages
`cookie-parser` and `cookie-signature`, which call `node:crypto` themselves: that part is not the layer's.

**The ETag of a small body.** `EVP_EncodeBlock()` of BoringSSL takes as long for the 20 bytes of a SHA-1 as the hash
of a twelve-byte body does: it is made to take the same time whatever the bytes are. A tag is no secret, so a table does
it. The tag of 12 bytes: 409 → 272 ns; of 1 kB: 1,773 → 1,624 ns. This is the 3 to 8 % that nearly every kind with a
tag gained, and why the kinds without one (the 404 of the final handler, `res.write()` and `res.end()`, trailers,
`res.status(204).end()`, `express.fastETag`) are where they were.

**`mergeParams`.** `Object.assign()` from an object without a prototype, as `req.params` is, takes three times as long as a
loop. **`OPTIONS`**: the Allow line of a path is kept by the methods it is made of, 64 of them.

**Smaller things everywhere.** A handler like `(req, res) => res.send()` returns the response, which was asked whether
it is a `Promise` before whether it has a `then()`: the order of Express's router is the cheaper one for what is none.
`content-disposition` is not asked of `require()` in each call.

## A `res.set()` that a program replaced

Express's `res.send()` sets the Content-Length and the ETag through `this.set()`, so a program that puts its own function
there sees both, and may change them. The layer lets uWS count the body and make the tag as it sends them, and looked at
whether `res.setHeader()`, `res.end()` and `res.writeHead()` were the layer's own before it did so, not at `res.set()`: a
replaced one was called for the Content-Type only, and a tag it changed was not sent. Now such a response takes the longer
way, on which each field goes through `res.set()`. `tests/express/compat/scenarios/patterns/response-set-replaced.js`
replaces it on one response and on `app.response`: the same calls and the same bytes as on Express, where the base
differed in sixteen of its twenty responses.

## What the base had already

This exploration began on an older tree, where `res.sendStatus(204)` took 37,500 instructions and `res.send()` of text
23,800. Three of the outliers it found there had been cured by other changes when it was merged, and its own cures of
them were left out:

- **Removing a header (204, 205, 304).** `delete` turned the object of the headers into a hash table. The header fields
  of a response are lists that responses share now ([express-behind-middleware.md](express-behind-middleware.md)), and
  removing one makes no hash table. In the base `res.sendStatus(204)` took 21,700 instructions, 2,000 more than text.
- **One field of the request.** It added `req.getHeaderValues(key)` to the addon; `requestField()` of the base reads
  the same from the string it has without a call into the addon.
- **A query of one key with several characters (`?page=2`).** It added a parser for a query of one pair; the base shows
  Node's parser other keys once, so that it no longer misses its inline cache ([express-tier-up.md](express-tier-up.md)).
  Kind 70 is that request: 23,700 instructions in the base, as kind 3 with its one-letter key.

## Function by function

Old and new in turn in one process, on a reserved core; median of 15 rounds of 20,000 calls, ns per call.

| Function | Node 26: before | now | Bun: before | now |
| --- | ---: | ---: | ---: | ---: |
| `res.type('text')`: the type of the name | 246 | 14 | 474 | 15 |
| the ETag of 12 bytes (`uWS.etag()`) | 409 | 272 | 352 | 342 |
| the ETag of 1 kB | 1,773 | 1,624 | 1,748 | 1,747 |
| the signature of a cookie (`cookie-signature.sign()`) | 3,252 | 1,232 | 1,947 | 1,442 |
| `createHmac()` against `uWS.hmac()` | 3,248 | 1,252 | 1,919 | 1,424 |
| `req.accepts('json')` of a browser's Accept, without reading the headers | 2,570 | 175 | 1,944 | 152 |
| `req.accepts('text', 'html', 'json')` | 3,600 | 346 | 2,783 | 347 |
| `req.acceptsLanguages('en', 'de')` | 1,902 | 168 | 1,000 | 137 |
| `req.acceptsEncodings('gzip')` | 1,477 | 103 | 982 | 106 |
| `req.acceptsCharsets('utf-8')` | 1,026 | 76 | 313 | 83 |

The tag of Bun is made by `src/bun.js`, which did not change.

## What is still dear, and why

- **Signed cookies read** (kinds 8 and 83): `createHmac()` in the npm packages.
- **`res.render()`**: the locals are merged by spreading three objects, and the answer goes in the next tick, so the headers are kept.
- **Brackets in a query** (4, 5) and in a form (13): the extended parser itself.
- **`req.is()`, the request's fields** (16, 27): these do read all headers.
- **`res.redirect()`, `res.format()`**: negotiation, Vary, an encoded and an escaped target. Nothing stands out in the profile.
- **`OPTIONS`, the 404, `res.redirect()`**: their gain is 2.9 to 3.7 because Express does little there, not because the layer does much.
- **128 kB** (58): the SHA-1 of the ETag; `express.fastETag` is there for that.
- **Files, morgan, the fields of a proxy, `express.validate()`, request bodies, compression**: in the sweep for completeness, not touched here.
- `express.urlencoded({ extended: false })` does not have the one-key miss of `querystring.parse()`: `tier-up.js` looks at
  the inline caches of kind 12 and finds none that misses.
- What an HTTP error costs (kind 60, a body that fails `express.validate()`) is the subject of [express-errors.md](express-errors.md).

## How it was checked

All of this on the tree as it is, with the addon built by gcc for Node 26, 24 and 22.

- Express's own suite: 1,261 of 1,261 on Node 26, 24 and 22, and on each of them served by `http.createServer(app)`; on
  Node 26 without the addon too. On Bun 1,251, and 1,258 served by node:http, as in the base.
- `tests/express/compat`: 320 of 323 scenarios behave as on Express and the 3 known ones, on Node 26, 24 and 22; over TLS
  313 and the 10 known; 323 of 323 served by node:http, over TLS too, and without the addon. On Bun 202 and 121 known, as
  in the base, and served by node:http the same 62 differ, each in the same place, as in the base. The scenario of the
  replaced `res.set()`, which is new, passes in each of these ways.
- `tier-up.js` with the 91 kinds on Node 26, 24 and 22: no function that V8 does not get to optimize, no inline cache
  that misses. `garbage.js` with them on Node 26: no request outlives the young generation.
- `req.accepts*()` against the npm packages `accepts` and `negotiator`: 105,989 cases, all equal
  (`tests/express/lib/accepts.js`). Signatures against `cookie-signature`: 40,504 cases
  (`tests/express/lib/cookie-signature.js`). Both on Node and on Bun.
- `uWS.hmac()` against `node:crypto`: 200,000 random pairs of data and key (text with characters above U+00FF and lone
  surrogates, `Buffer`, `ArrayBuffer`, `DataView`, `Uint16Array`; up to 5,000 bytes) on each of Node 26, 24, 22 and Bun, no
  difference. `tests/respond.js` has it for each of seven inputs as data and as key, and what it refuses;
  `tests/express/no-addon.js` for the package without its addon.
- Conditional requests against Express (`tests/express/conditional-random.js`, new): 12,000 random ones over three seeds
  (`If-None-Match` with the right tag, another, a list, `*`, a weak one; `If-Modified-Since`; `Cache-Control: no-cache`;
  other fields beginning with `if-`; `res.send()`, `res.json()` and `res.sendStatus()`; `GET`, `HEAD` and `POST`; the
  ETag disabled), status, fields and body compared: none differs.
- The other tests of the layer (`headers-random.js`, 238,466 calls on 20,000 responses against node:http;
  `compression.js`, `file-cache.js`, `precompressed.js`, `body-after-head.js`, `large-bodies.js`, `validate.js`,
  `lifecycle.js`, `cluster.js`, `security.js`, the upgrade, connection and tracing tests) on Node 26, 24 and 22, the tests of
  the raw API on each and on Bun, and the typings of `uWS.hmac()` (`tests/types/uws/hmac.ts`).
- With the address and undefined-behaviour sanitizers, on Node 26: the suite, the scenarios over TCP and TLS and the tests
  above, no report.

One test fails on Bun as it does in the base: of the 4,000 random responses of `tests/express/compression.js` one differs
in about one run of five while the machine is busy (one of five runs of the base, two of five of this tree; the same
response each time, which passes when it is asked for alone). Not found why.

Not done: the scenarios of `benchmark/express` before and after. Kinds 0, 1, 2, 17 and 40 of the sweep are close to several of them.
