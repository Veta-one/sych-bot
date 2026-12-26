const https = require('node:https');
const dns = require('node:dns');
const { isIP } = require('node:net');
const { publicAddress, photoFormat } = require('./rich-photos');
const { sourceReadForbidden } = require('./content-policy');

const MAX_BYTES = 8 * 1024 * 1024;

function imageRequest(text, replyText = '') {
  const request = String(text || '').slice(0, 8000);
  const intent = request.replace(/^\s*>.*$/gm, ' ')
    .replace(/\x60{3}[\s\S]*?\x60{3}|\x60[^\x60\n]*\x60|«[^»]*»|“[^”]*”|"[^"]*"|'[^'\n]*'|https?:\/\/\S+/gi, ' ');
  if ((!/(?:фото|картинк|снимк|снимок|изображени|скрин|photo|picture|image)/iu.test(intent)
      && !(/https?:\/\//i.test(request) && /(?:опиши|посмотри|глянь|оцени|describe|review)/iu.test(intent)))
    || !/(?:опиши|посмотри|глянь|разбер|проанализируй|прочитай|оцени|распознай|(?:что|кто|где) (?:там |тут |здесь )?(?:на |за |изображ|видно|показан)|describe|what (?:is )?(?:in|on)|read)/iu.test(intent)
    || /не используй (?:сеть|интернет)|без (?:выхода в )?(?:сеть|интернет)/iu.test(intent)
    || /(?<!\p{L})не\s+(?:(?:надо|нужно|стоит)\s+)?(?:смотр|скач|загруж|загруз|откры|разбир|описы)|без интернет/iu.test(intent)
    || sourceReadForbidden(request)) return null;
  const source = /https?:\/\//i.test(request) ? request : String(replyText).slice(0, 8000);
  return source.match(/https?:\/\/[^\s<>"']+?\.(?:jpe?g|png|webp|gif|bmp)(?:[?#][^\s<>"']*)?(?=$|[\s,.;!)]|["'<>])/iu)?.[0]
    ?.replace(/[),.;!]+$/, '') || null;
}

function validImage(buffer, mime) {
  if (mime === 'image/webp') return buffer.length > 20 && buffer.toString('ascii', 0, 4) === 'RIFF'
    && buffer.toString('ascii', 8, 12) === 'WEBP' && buffer.readUInt32LE(4) + 8 === buffer.length;
  if (mime === 'image/gif') return buffer.length > 13 && /^GIF8[79]a$/.test(buffer.toString('ascii',0,6))
    && buffer.at(-1) === 0x3b;
  return photoFormat(buffer) === (mime === 'image/jpeg' ? 'jpg' : 'png');
}

// The DNS check is the socket's own lookup. There is no second resolution,
// pooled connection, redirect, proxy selection or decompression step.
async function readImage(target, { get = https.get, lookup = dns.lookup } = {}) {
  let url;
  try { url = new URL(target); } catch { throw Error('IMAGE_URL'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.href.length > 2048
    || isIP(url.hostname) || !/^(?:[a-z0-9-]{1,63}\.)+[a-z0-9-]{2,63}$/i.test(url.hostname)
    || /\.(?:local|localhost|internal|test|invalid|lan|home|arpa)$/i.test(url.hostname)) throw Error('IMAGE_URL');

  const signal = AbortSignal.timeout(8000);
  const options = {
    signal, agent: false, family: 4, autoSelectFamily: false,
    headers: { Accept: 'image/jpeg,image/png,image/webp,image/gif', 'Accept-Encoding': 'identity' },
    lookup: (hostname, _, done) => lookup(hostname, { family:4, all:false }, (err,address,family) => {
      if (err || signal.aborted || family !== 4 || isIP(address) !== 4
        || !publicAddress(address) || address.startsWith('192.88.99.')) return done(Error('IMAGE_ADDRESS'));
      done(null,address,4);
    }),
  };
  try {
    const response = await new Promise((resolve,reject) => get(url,options,resolve).once('error',reject));
    const mimeType = String(response.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (response.statusCode !== 200 || !/^image\/(?:jpeg|png|webp|gif)$/.test(mimeType)
      || Number(response.headers['content-length']) > MAX_BYTES
      || !/^identity$/i.test(response.headers['content-encoding'] || 'identity')) {
      response.destroy();
      throw Error('IMAGE_RESPONSE');
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      if (signal.aborted || size > MAX_BYTES) { response.destroy(); throw Error('IMAGE_SIZE'); }
      chunks.push(chunk);
    }
    const buffer = Buffer.concat(chunks,size);
    if (!validImage(buffer,mimeType)) throw Error('IMAGE_FORMAT');
    return { buffer, mimeType };
  } catch {
    throw Error('IMAGE_UNAVAILABLE');
  }
}

module.exports = { imageRequest, readImage };
