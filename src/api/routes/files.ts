/** Saved film and traffic-capture files: list, download and delete. File names are validated by the stores, so a path can't escape its directory. */

import { createReadStream, statSync } from 'fs';
import { deleteCapture, listCaptures, capturePath } from '../../captureFiles';
import { deleteFilm, filmPath, listFilms } from '../../rooms/filmStore';
import { ApiError } from '../router';
import type { IncomingMessage, ServerResponse } from 'http';
import type { Router } from '../router';

/** Streams a file as a download with an ETag (size and modification time): a client that already has it gets a 304. */
function sendFile(req: IncomingMessage, res: ServerResponse, path: string, file: string, type: string): void {
  const stat = statSync(path);
  const etag = `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
  const headers = { ETag: etag, 'Cache-Control': 'no-cache', 'Content-Type': type, 'Content-Disposition': `attachment; filename="${file.replace(/[^A-Za-z0-9._-]/g, '_')}"` };
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache' });
    res.end();
    return;
  }
  res.writeHead(200, { ...headers, 'Content-Length': stat.size });
  createReadStream(path).pipe(res);
}

export function registerFileRoutes(router: Router): void {
  router.get('/films', (_request, { filmsDir }) => ({ body: { films: listFilms(filmsDir) } }));

  router.get('/films/:file', ({ params, req, res }, { filmsDir }) => {
    const path = filmPath(filmsDir, params.file!);
    if (!path) throw new ApiError(404, 'no such film');
    sendFile(req, res, path, params.file!, 'application/octet-stream');
    return { streamed: true };
  });

  router.delete('/films/:file', ({ params }, { filmsDir }) => {
    if (!deleteFilm(filmsDir, params.file!)) throw new ApiError(404, 'no such film');
    return { body: {} };
  });

  router.get('/captures', (_request, { capturesDir }) => ({ body: { captures: capturesDir ? listCaptures(capturesDir) : [] } }));

  router.get('/captures/:file', ({ params, req, res }, { capturesDir }) => {
    const path = capturesDir ? capturePath(capturesDir, params.file!) : null;
    if (!path) throw new ApiError(404, 'no such capture');
    sendFile(req, res, path, params.file!, 'text/plain; charset=utf-8');
    return { streamed: true };
  });

  router.delete('/captures/:file', ({ params }, { capturesDir }) => {
    if (!capturesDir || !deleteCapture(capturesDir, params.file!)) throw new ApiError(404, 'no such capture');
    return { body: {} };
  });
}
