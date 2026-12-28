// Run with node scripts/regression/muse.mjs after building the server. Loopback only.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { executeImageTask } from '../../server/dist/lib/imageApi.js'
import { imageExtensionError } from '../../server/dist/lib/imageCapabilities.js'
import { fetchMuseVideoContent, museReferenceError, museSafetyId } from '../../server/dist/lib/museApi.js'
import { MUSE_MODELS, musePromptError, museSizeError } from '../../server/dist/lib/museProtocol.js'
import { resolveEffectiveMaxReferenceImages } from '../../server/dist/lib/maxReferenceImages.js'
import { downloadVideoOutput, pollVideoGeneration, submitVideoGeneration } from '../../server/dist/lib/videoApi.js'

const sharp = createRequire(new URL('../../server/package.json', import.meta.url))('sharp')
const image = await sharp({create:{width:64,height:64,channels:3,background:'#2378aa'}}).png().toBuffer()
const b64_json = image.toString('base64')
const data = `data:image/png;base64,${b64_json}`
const key = randomUUID()
const root = await realpath(tmpdir())
const dir = await mkdtemp(path.join(root, 'pictelier-muse-'))
const input = {filePath:path.join(dir, 'ref.png'), mimeType:'image/png'}
const calls = []
const status = [404, 'queued', 'in_progress', 'completed', 'failed']
const server = createServer(async (req, res) => {
  if (req.headers.authorization !== `Bearer ${key}`) return res.writeHead(401).end()
  const parts = []
  for await (const chunk of req) parts.push(chunk)
  const body = parts.length ? JSON.parse(Buffer.concat(parts)) : undefined
  calls.push({path:req.url, method:req.method, body})
  const send = obj => res.writeHead(200, {'Content-Type':'application/json'}).end(JSON.stringify(obj))
  if (req.url.startsWith('/v1/images/')) return send({data:Array.from({length:body.n}, () => ({b64_json}))})
  if (req.url === '/v1/videos') return send({id:'test-id',status:'queued'})
  if (req.url === '/v1/videos/test-id') {
    const state = status.shift()
    if (state === 404) return res.writeHead(404).end()
    return send({status:state, id:'test-id', seconds:'30', ...(state === 'failed' && {error:{code:'invalid_ref'}})})
  }
  if (req.url === '/v1/videos/test-id/content') return res.writeHead(200, {'Content-Type':'video/mp4'}).end('sample')
  if (req.url === '/v1/videos/generations') return send({request_id:'xai-id'})
  res.writeHead(400).end()
}).listen(0, '127.0.0.1')
await once(server, 'listening')
try {
  await writeFile(input.filePath, image)
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1/`
  const profile = apiMode => ({baseUrl, apiMode, model:MUSE_MODELS[apiMode], referenceImageMode:'original', timeoutSeconds:5})
  const provider = profile('muse_images')
  const video = profile('muse_videos')
  const reference = {absolutePath:input.filePath, bytes:image.length, mimetype:'image/png'}
  assert.equal(await museReferenceError(video, [reference]), null)
  assert.ok(await museReferenceError(video, [{...reference,bytes:50_000_001}]))
  assert.ok(await museReferenceError(provider, [{...reference,mimetype:'text/html'}]))
  const tiny = path.join(dir, 'tiny.png')
  await sharp(image).resize(12,12).toFile(tiny)
  assert.ok(await museReferenceError(video, [{...reference,absolutePath:tiny}]))
  const safetyIdentifier = museSafetyId(key, {ownerKind:'usage_code',ownerUsageCodeId:'test'})
  assert.match(safetyIdentifier, /^[a-f0-9]{64}$/)
  assert.notEqual(safetyIdentifier, museSafetyId(key, {ownerKind:'admin'}))
  assert.equal(resolveEffectiveMaxReferenceImages(provider), 10)
  assert.equal(resolveEffectiveMaxReferenceImages(video), 20)
  for (const size of ['auto','512x512','513x511','1024x256','256x1024','2880x1600']) assert.equal(museSizeError(size), null)
  for (const size of ['16:9','1025x256','255x1024','480x512','2881x1600']) assert.ok(museSizeError(size))
  assert.ok(musePromptError('@Image1 @Image1', 10, false))
  assert.ok(musePromptError('@Image2', 1, true))
  assert.equal(musePromptError('@Image20', 20, true), null)
  assert.ok(musePromptError('文'.repeat(32001), 0, true))
  const params = {size:'513x511',quality:'auto',moderation:'auto',output_format:'webp',n:3}
  assert.ok(imageExtensionError({...params,n:11}, provider, 0))
  assert.ok(imageExtensionError(params, provider, 1, true))
  const payload = {prompt:'text',provider,params,inputImages:[]}
  const generated = await executeImageTask(null, payload, key, {safetyIdentifier})
  assert.equal(generated.length, 3)
  assert.equal(generated[0].mimeType, 'image/png')
  assert.deepEqual(calls, [{path:'/v1/images/generations',method:'POST',body:{model:'muse-image-2.0',prompt:'text',
    size:'513x511',n:3,output_format:'webp',response_format:'b64_json',safety_identifier:safetyIdentifier}}])
  for (const external of [false,true]) {
    await executeImageTask(null, {...payload,prompt:'@Image1',provider:{...provider,publicReferenceEnabled:external},inputImages:[input]},
      key, {publicReferenceImageUrl:() => baseUrl+'fixture'})
    assert.equal(calls.at(-1).path, '/v1/images/edits')
    assert.deepEqual(calls.at(-1).body.images, [{image_url:external ? baseUrl+'fixture' : data}])
  }
  const clip = {provider:video,prompt:'clip',params:{duration:30,resolution:'720p',aspect_ratio:'21:9'},inputImages:[],safetyIdentifier}
  assert.equal(await submitVideoGeneration(clip, key), 'test-id')
  assert.deepEqual(calls.at(-1), {path:'/v1/videos',method:'POST',body:{model:'muse-video-2.0',prompt:'clip',duration:30,
    resolution:'720p',ratio:'21:9',safety_identifier:safetyIdentifier}})
  await submitVideoGeneration({...clip,inputImages:Array(20).fill(input)}, key)
  assert.deepEqual(calls.at(-1).body.reference_images, Array(20).fill({image_url:data}))
  await assert.rejects(submitVideoGeneration({...clip,inputImages:Array(21).fill(input)}, key))
  for (const expected of ['queued','queued','in_progress','done','failed']) {
    const result = await pollVideoGeneration(video, key, 'test-id', true)
    assert.equal(result.status, expected)
    if (expected === 'done') assert.equal(result.video.duration, 30)
    if (expected === 'failed') assert.equal(result.error.code, 'invalid_ref')
  }
  assert.equal(await (await fetchMuseVideoContent(video, key, 'test-id')).text(), 'sample')
  await assert.rejects(downloadVideoOutput(dir, new Response('broken media response')), /MP4/)
  await assert.rejects(downloadVideoOutput(dir, new Response('tiny')), /视频下载不完整/)
  assert.equal(calls.filter(c => c.path === '/v1/videos' && c.method === 'POST').length, 2)
  const xai = {...clip, provider:{...profile('videos'),model:'legacy'},params:{resolution:'480p',duration:6},inputImages:[input]}
  assert.equal(await submitVideoGeneration(xai, key), 'xai-id')
  assert.deepEqual(calls.at(-1).body, {model:'legacy',prompt:'clip',resolution:'480p',duration:6,image:{url:data}})
  console.log('PASS Muse: image generation, edit, references, bounds, video POST/GET/content, failure states, xAI isolation')
} finally {
  server.closeAllConnections(); server.close()
  if (path.dirname(dir) === root && path.basename(dir).startsWith('pictelier-muse-') && await realpath(dir) === dir) {
    await rm(dir, {recursive:true})
  }
}
