/*
 * Copyright 2026 Google LLC
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * @fileoverview Turns a fetch Response into a stream of decoded bytes.
 *
 * The site ships pre-compressed `*.gz` files. GitHub Pages (and Python's
 * http.server) serve them as `application/gzip` without Content-Encoding, so
 * the browser hands us gzip bytes; a host that adds `Content-Encoding: gzip`
 * makes the browser hand us the plain bytes instead. We sniff the first bytes
 * and decompress only when needed. Anything else is an error.
 */

const GZIP_SIGNATURE = [0x1f, 0x8b];

/**
 * @param {!Uint8Array} bytes
 * @param {!Array<number>} signature
 * @return {boolean}
 */
function startsWith(bytes, signature) {
  return signature.every((value, index) => bytes[index] === value);
}

/**
 * @param {!Array<!Uint8Array>} chunks
 * @param {number} totalLength
 * @return {!Uint8Array}
 */
function concatenate(chunks, totalLength) {
  if (chunks.length === 1) return chunks[0];
  const joined = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return joined;
}

/**
 * @param {!Uint8Array} bytes
 * @return {string}
 */
function hexPrefix(bytes) {
  return Array.from(bytes.subarray(0, 8),
                    (value) => value.toString(16).padStart(2, '0'))
      .join(' ');
}

/**
 * Opens the decoded body of a response.
 * @param {!Response} response A response that has not been read yet.
 * @param {!Array<number>} plainSignature Bytes an already-decoded body starts
 *     with (for example the container magic).
 * @param {function(number): void} onTransferredBytes Called with the length of
 *     every chunk received from the network, before decompression.
 * @return {!Promise<!ReadableStream<!Uint8Array>>}
 */
export async function openDecodedBody(response, plainSignature,
                                      onTransferredBytes) {
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} ${response.statusText} for ` +
                    `${response.url}`);
  }
  if (!response.body) throw new Error(`No response body for ${response.url}`);
  const reader = response.body.getReader();
  const signatureLength = Math.max(GZIP_SIGNATURE.length, plainSignature.length);
  const leadingChunks = [];
  let leadingLength = 0;
  while (leadingLength < signatureLength) {
    const {done, value} = await reader.read();
    if (done) {
      throw new Error(`${response.url}: body ended after ${leadingLength} ` +
                      `bytes`);
    }
    onTransferredBytes(value.byteLength);
    leadingChunks.push(value);
    leadingLength += value.byteLength;
  }
  const leading = concatenate(leadingChunks, leadingLength);
  const networkStream = new ReadableStream({
    start(controller) {
      controller.enqueue(leading);
    },
    async pull(controller) {
      const {done, value} = await reader.read();
      if (done) {
        controller.close();
        return;
      }
      onTransferredBytes(value.byteLength);
      controller.enqueue(value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
  if (startsWith(leading, GZIP_SIGNATURE)) {
    return networkStream.pipeThrough(new DecompressionStream('gzip'));
  }
  if (startsWith(leading, plainSignature)) return networkStream;
  throw new Error(`${response.url}: unrecognized body prefix ` +
                  `${hexPrefix(leading)}`);
}

/**
 * Fetches a URL and returns its fully decoded body.
 * @param {string} url
 * @param {!Array<number>} plainSignature See openDecodedBody.
 * @return {!Promise<!Uint8Array>}
 */
export async function fetchDecodedBytes(url, plainSignature) {
  const response = await fetch(url);
  const stream = await openDecodedBody(response, plainSignature, () => {});
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
