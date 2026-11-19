const text = value => ({type:'text',text:value});
const image = url => ({type:'image_url',image_url:{url}});
const nodes = (xml, local) => Array.from(xml.getElementsByTagNameNS('*',local));
const parse = s => new DOMParser().parseFromString(s,'application/xml');
const figure = q => q.match(/(?:图|fig(?:ure)?\.?)[\s　]*(\d+(?:[.-]\d+)*[a-z]?)/i)?.[1];
function explicitPage(q) {
  const m = q.match(/第\s*(\d+)\s*页|(?:page|页码)\s*(\d+)/i);
  return m ? Number(m[1] || m[2]) : null;
}
function figureMatch(s,id) {
  return id && new RegExp('(?:图|fig(?:ure)?\\.?)\\s*'+id.replaceAll('.','\\.')+'(?![0-9])','i').test(s);
}
async function scaledImage(blob) {
  const bitmap = await createImageBitmap(blob);
  try {
    const scale = Math.min(1,1800/Math.max(bitmap.width,bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1,Math.round(bitmap.width*scale));
    canvas.height = Math.max(1,Math.round(bitmap.height*scale));
    const ctx = canvas.getContext('2d');
    ctx.fillStyle='#fff'; ctx.fillRect(0,0,canvas.width,canvas.height); ctx.drawImage(bitmap,0,0,canvas.width,canvas.height);
    return image(canvas.toDataURL('image/jpeg',0.86));
  } finally { bitmap.close(); }
}

async function readPdf(file,question,signal) {
  const pdfjs = await import('../../vendor/pdfjs/pdf.min.mjs');
  const base = chrome.runtime.getURL('vendor/pdfjs/');
  pdfjs.GlobalWorkerOptions.workerSrc = base+'pdf.worker.min.mjs';
  const doc = await pdfjs.getDocument({data:new Uint8Array(await file.arrayBuffer()),isEvalSupported:false,
    cMapUrl:base+'cmaps/',cMapPacked:true,standardFontDataUrl:base+'standard_fonts/'}).promise;
  try {
    const requested = explicitPage(question);
    if (requested !== null && (requested < 1 || requested > doc.numPages)) throw Error('指定页超出文档范围，共 '+doc.numPages+' 页。');
    const fig = figure(question);
    let excerpt='', bestPage=0, bestScore=0;
    const scanned=[];
    const first = requested || 1, last = requested || doc.numPages;
    for (let n=first;n<=last;n++) {
      signal.throwIfAborted();
      const page=await doc.getPage(n);
      const items=(await page.getTextContent()).items;
      const lines=items.map(i=>(i.str || '') + (i.hasEOL ? '\n' : ' ')).join('');
      if (lines.trim().length<20) scanned.push(n);
      const matching=lines.split('\n').filter(s=>figureMatch(s,fig));
      const score=matching.some(s=>/^\s*(图|fig)/i.test(s))?2:Number(matching.length>0);
      if (score>bestScore) {bestPage=n; bestScore=score;}
      if (excerpt.length<40000 || requested) excerpt+=('\n[第 '+n+' 页]\n'+lines).slice(0,Math.max(0,40000-excerpt.length));
      page.cleanup();
    }
    const selected = requested?[requested]:bestPage?[bestPage]:scanned.slice(0,3);
    const parts=[text(file.name+'，共 '+doc.numPages+' 页。正文摘录（最多四万字符）'+excerpt)];
    if (scanned.length>selected.length && !requested && !bestPage)
      parts.push(text('扫描文档本轮仅附前 '+selected.length+' 个扫描页。其他页需用户指定页码。'));
    for (const n of selected) {
      signal.throwIfAborted();
      const page=await doc.getPage(n);
      const v=page.getViewport({scale:1});
      const viewport=page.getViewport({scale:Math.min(2,1750/Math.max(v.width,v.height))});
      const canvas=document.createElement('canvas');
      canvas.width=Math.ceil(viewport.width);canvas.height=Math.ceil(viewport.height);
      await page.render({canvasContext:canvas.getContext('2d'),viewport}).promise;
      parts.push(text('第 '+n+' 页页面图像'),image(canvas.toDataURL('image/jpeg',0.86)));
      canvas.width=0;
    }
    return parts;
  } finally { await doc.destroy(); }
}

async function readWord(file,question,signal) {
  const zip=await JSZip.loadAsync(await file.arrayBuffer());
  const main=zip.file('word/document.xml');
  if (!main) throw Error('无法识别这个 Word 文档。');
  const doc=parse(await main.async('string'));
  const relFile=zip.file('word/_rels/document.xml.rels');
  const rels=relFile?nodes(parse(await relFile.async('string')),'Relationship'):[];
  const targets=new Map(rels.filter(r=>r.getAttribute('TargetMode')!=='External').map(r=>[r.getAttribute('Id'),r.getAttribute('Target')]));
  const paragraphs=nodes(doc,'p');
  const lines=paragraphs.map(p=>nodes(p,'t').map(n=>n.textContent).join(''));
  const id=figure(question);
  let caption=lines.findIndex(l=>figureMatch(l,id) && /^\s*(图|fig)/i.test(l));
  if (caption<0) caption=lines.findIndex(l=>figureMatch(l,id));
  const drawings=[];
  paragraphs.forEach((p,idx)=>{
    for (const n of [...nodes(p,'blip'),...nodes(p,'chart')]) {
      const rid=n.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships',n.localName==='chart'?'id':'embed');
      const target=targets.get(rid);
      if (target) drawings.push({idx,target,chart:n.localName==='chart'});
    }
  });
  if(caption>=0) drawings.sort((a,b)=>Math.abs(a.idx-caption)-Math.abs(b.idx-caption));
  const parts=[text(file.name+'\n'+lines.join('\n').slice(0,40000))];
  if (caption>=0) parts.push(text('图注附近文字：'+lines.slice(Math.max(0,caption-2),caption+3).join('\n')));
  for(const d of drawings.slice(0,caption>=0?2:3)){
    signal.throwIfAborted();
    const path=new URL(d.target,'https://doc.invalid/word/document.xml').pathname.slice(1);
    const entry=zip.file(decodeURIComponent(path));
    if (!entry) continue;
    if (d.chart) {
      parts.push(text('内嵌图表标签和数值：'+nodes(parse(await entry.async('string')),'v').map(n=>n.textContent).join(' ').slice(0,6000)));
    } else if (/\.(png|jpe?g|gif|webp|bmp)$/i.test(path)) {
      parts.push(text('文档插图附近：'+lines.slice(Math.max(0,d.idx-1),d.idx+3).join(' ').slice(0,500)),await scaledImage(await entry.async('blob')));
    }
  }
  return parts;
}

export async function attachmentParts(files,question,signal) {
  const parts=[];
  for (const f of files) {
    signal.throwIfAborted();
    if (f.size>25*1024*1024) throw Error(f.name+' 超过 25 MB，请按章节拆分。');
    if (/^image\/(png|jpeg|webp|gif|bmp)$/.test(f.type) || /\.(png|jpe?g|webp|gif|bmp)$/i.test(f.name))
      parts.push(text(f.name),await scaledImage(f));
    else if (/\.pdf$/i.test(f.name)) parts.push(...await readPdf(f,question,signal));
    else if (/\.docx$/i.test(f.name)) parts.push(...await readWord(f,question,signal));
    else if (/\.(txt|md)$/i.test(f.name)) parts.push(text(f.name+'\n'+(await f.text()).slice(0,40000)));
    else throw Error('暂不支持此格式：'+f.name);
  }
  return parts;
}
