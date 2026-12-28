// Exercise the real serializers against a loopback provider. Build the server first.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { AppDatabase } from '../../server/dist/lib/db.js'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { executeImageTask } from '../../server/dist/lib/imageApi.js'
import { applyBlankReferenceTaskSnapshot, shouldAddBlankReference } from '../../server/dist/lib/grokBlankReference.js'

const sharp = createRequire(new URL('../../server/package.json', import.meta.url))('sharp')
const original = await sharp({create:{width:80,height:96,channels:3,background:'#236f55'}}).png().toBuffer()
const png = original.toString('base64')
const fixture = `data:image/png;base64,${png}`
const temp = await realpath(tmpdir())
const work = await mkdtemp(path.join(temp, 'pictelier-ref-'))
const input = { filePath: path.join(work,'input.png'), mimeType: 'image/png' }
const requests = []
const mock = createServer(async (req,res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const body = Buffer.concat(chunks)
  const headers = req.headers
  const type = headers['content-type'] ?? ''
  const payload = type.startsWith('multipart') ? await new Response(body,{headers}).formData() : JSON.parse(body)
  requests.push({url:req.url, payload})
  if (req.url.endsWith('jobs/createTask')) return res.destroy()
  res.setHeader('Content-Type','application/json')
  res.end(JSON.stringify({data:[{b64_json:png}], candidates:[{content:{parts:[{inlineData:{mimeType:'image/png',data:png}}]}}]}))
})
mock.listen(0,'127.0.0.1')
await once(mock,'listening')
const origin = `http://127.0.0.1:${mock.address().port}`
const provider = {id:'test',name:'test',baseUrl:origin+'/v1',timeoutSeconds:5,referenceImageMode:'original'}
const db = new AppDatabase(':memory:')
const save = (grokApiCompat, value, apiMode='images') => db.upsertProviderProfile({
  ...provider, apiMode, grokApiCompat, grokAddBlankReferenceForSingleImage:value,
  model:'test', apiKeyEncrypted:'fixture', isDefault:true,
}).grokAddBlankReferenceForSingleImage
const params = {n:1,size:'auto',quality:'auto',moderation:'auto',output_format:'png'}
const publicUrls = {publicReferenceImageUrl:()=>origin+'/original',publicBlankReferenceUrl:()=>origin+'/blank'}
async function check(mode, enabled, count, external=false, model, mask=false) {
  const apiMode = mode === 'xai' ? 'images' : mode
  const configured = {...provider, apiMode, model:model ?? (apiMode === 'responses' ? 'gpt-5' : 'test'),
    grokApiCompat:mode==='xai',publicReferenceEnabled:external,grokAddBlankReferenceForSingleImage:save(mode==='xai',enabled,apiMode)}
  const on = shouldAddBlankReference(configured,'image',count)
  assert.equal(on,(enabled ?? (mode==='xai')) && count===1)
  const snapshot = applyBlankReferenceTaskSnapshot({...configured,grokAddBlankReferenceForSingleImage:!enabled},
    on ? {grok_add_blank_reference_for_single_image:true} : {})
  const inputImages = Array.from({length:count},()=>input)
  const before = requests.length
  const images = await executeImageTask(null,{provider:snapshot,prompt:'test',params,inputImages,maskImage:mask?input:null},'fixture',publicUrls)
  assert.equal(images.length,1)
  assert.equal(inputImages.length,count)
  assert.equal(requests.length,before+1)
  const {payload:p,url} = requests.at(-1)
  let refs = []
  if (p instanceof FormData) {
    refs = await Promise.all(p.getAll('image[]').map(async f=>'data:'+f.type+';base64,'+Buffer.from(await f.arrayBuffer()).toString('base64')))
    assert.equal(p.has('mask'),mask)
  } else if (apiMode === 'ark_images') {
    assert(url.endsWith('/images/generations'))
    assert.equal(p.watermark,false)
    assert.equal(p.output_format,params.output_format)
    assert.equal(p.model,configured.model)
    if (!count) assert(!Object.hasOwn(p,'image'))
    else if (count===1 && !on) assert.equal(typeof p.image,'string')
    else assert(Array.isArray(p.image))
    refs = !count ? [] : Array.isArray(p.image) ? p.image : [p.image]
  } else if (url.endsWith(':generateContent')) {
    refs = p.contents[0].parts.slice(1).map(v=>v.fileData?.fileUri ?? 'data:'+v.inlineData.mimeType+';base64,'+v.inlineData.data)
  } else if (url.endsWith('/responses')) {
    if (Array.isArray(p.input)) refs = p.input[0].content.filter(v=>v.type==='input_image').map(v=>v.image_url)
    assert.equal(!!p.tools[0].input_image_mask,mask)
  } else if (url.endsWith('/chat/completions')) {
    const content = p.messages[0].content
    if (Array.isArray(content)) refs = content.slice(1).map(v=>v.image_url.url)
  } else if (url.endsWith('/edits')) refs = (p.images ?? [p.image]).map(v=>v.url ?? v.image_url)
  assert.equal(refs.length,count+Number(on),[mode,enabled,count,external].join(':'))
  for (let i=0;i<count;i++) assert.equal(refs[i],external?origin+'/original':fixture)
  if (on && external) assert.equal(refs[1],origin+'/blank')
  if (on && !external) {
    assert.match(refs[1],/^data:image\/png;base64,/)
    const {data,info} = await sharp(Buffer.from(refs[1].split(',')[1],'base64')).raw().toBuffer({resolveWithObject:true})
    assert.deepEqual([info.width,info.height],[64,64]); assert(data.every(v=>v===255))
  }
}
try {
  await writeFile(input.filePath,original)
  assert.equal(save(true),1) // newly created xAI Images
  assert.equal(save(true,false),0)
  assert.equal(save(true),0) // keep explicit opt-out on an unrelated update
  assert.equal(save(true,undefined,'videos'),0)
  assert.equal(save(true),1) // switch back to xAI Images
  assert.equal(save(false),0) // same protocol, different provider
  for (const mode of ['images','xai','responses','completions','gemini','ark_images']) {
    for (const [enabled,n] of [[undefined,1],[false,1],[true,0],[true,1],[true,2]]) await check(mode,enabled,n)
    if (mode!=='responses') await check(mode,true,1,true)
  }
  await check('images',true,1,false,'gpt-5',true)
  await check('responses',true,1,false,'gpt-image-2',true)
  await check('ark_images',true,1,false,'doubao-seedream-5-5-261028')
  await check('ark_images',true,1,true,'dola-seedream-5-5-261028')
  await check('ark_images',false,1,true,'doubao-seedream-5-5-261028')
  await check('ark_images',true,10,false,'dola-seedream-5-5-261028')
  for (const apiMode of ['videos','kie','wavespeed','venice_images']) {
    assert(!shouldAddBlankReference({apiMode,grokAddBlankReferenceForSingleImage:1},'image',1))
  }
  assert(!shouldAddBlankReference({apiMode:'images',grokAddBlankReferenceForSingleImage:1},'video',1))
  console.log('PASS',requests.length,'image requests: xAI Images default on, others off, explicit opt-out, snapshots, single/multiple, URL, mask, fallback, PNG pixels')
  const before = requests.length
  await assert.rejects(executeImageTask(null,{provider:{...provider,apiMode:'kie',model:'test'},prompt:'test',params,inputImages:[]},'fixture'))
  assert.equal(requests.length-before,1)
  console.log('PASS Kie: one billable POST after socket loss')
} finally {
  db.sqlite.close()
  mock.closeAllConnections(); mock.close()
  if (path.dirname(work)===temp && path.basename(work).startsWith('pictelier-ref-') && await realpath(work)===work) await rm(work,{recursive:true})
}
