"""End-to-end PHP gate check with an isolated queue and fabricated replies. No external calls."""
import hashlib, gzip, json, os, shutil, socket, subprocess, tempfile, time, urllib.request, urllib.error
from pathlib import Path

def sha(b):
    return hashlib.sha256(b).hexdigest()

with tempfile.TemporaryDirectory() as temp:
    root=Path(temp)
    doc=root/'site'
    shutil.copytree(Path(__file__).resolve().parents[1]/'server',doc)
    (doc/'config.php').write_text("""<?php return ['private_dir'=>dirname(__DIR__), 'partner_links_file'=>dirname(__DIR__).DIRECTORY_SEPARATOR.'links.json','catalogue_file'=>dirname(__DIR__).'/catalogue.json'];""")
    (root/'desktop-upload.sha256').write_text(sha(b'fixture'))
    (root/'pc-partner-worker.json').write_text(json.dumps({'digest':sha(b'b'*64)}))
    (root/'links.json').write_text('{"version":1,"links":{}}')
    (doc/'resolve.php').write_text("""<?php require __DIR__.'/partner_links.php'; $c=require __DIR__.'/config.php';echo json_encode(rp_partner_target($_GET['id'],$c['catalogue_file'],$c['partner_links_file']));""")
    queue=root/'desktop-upload-queue'
    queue.mkdir()
    (queue/'fresh-worker.ready').touch()
    with socket.socket() as sock:
        sock.bind(('127.0.0.1',0))
        host='127.0.0.1:'+str(sock.getsockname()[1])
    url='http://'+host+'/'
    server=subprocess.Popen(['php','-n','-S',host,'-t',str(doc)],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    try:
        def post(action,value,expected=200,proof='b'*64,token='fixture'):
            body=value if isinstance(value,bytes) else json.dumps(value).encode()
            headers={'X-RP-Token':token,'X-RP-Worker':proof,'Content-Type':'application/json'}
            if isinstance(value,bytes): headers['Content-Encoding']='gzip'
            req=urllib.request.Request(url+'collector/rp-preflight.php?action='+action,body,headers)
            try: res=urllib.request.urlopen(req,timeout=4)
            except urllib.error.HTTPError as error: res=error
            raw=res.read()
            assert res.status==expected,(res.status,raw[:400])
            return json.loads(raw)
        for tries in range(50):
            try: post('index',{},403,'a'*64);break
            except urllib.error.URLError:time.sleep(.1)
        device='rp_'+'c'*16+'_'+'d'*64
        device_file=root/('desktop-device-'+'c'*16+'.sha256')
        device_file.write_text(sha(device.encode()))
        assert post('index',{},token=device)['version']==1
        post('index',{},401,token=device+'x')
        device_file.unlink()
        post('index',{},401,token=device)
        assert post('index',{})['version']==1
        assert post('reserve',{})['wait']==0
        blocks={'products':[],'complete':True}
        for market in ['returns','goldbox','specials','rocketfresh']:
            key=('' if market=='returns' else market+':')+'1:2:3'
            dst='https://www.coupang.com/vp/products/1?itemId=2&vendorItemId=3'
            source=dst+('&landingType=USED_DETAIL' if market=='returns' else '')
            row={'productId':'1','itemId':'2','vendorItemId':'3','originalUrl':source,'id':key}
            data={'sourceKey':market,'runId':'test-'+market,'products':[row],'productCount':1,'collectionComplete':False,'status':'partial'}
            action='ingest'
            if market=='rocketfresh':
                action+='&market=rocketfresh'
                data.update(kind='rocketfresh_v1',sourceUrl='https://www.coupang.com/np/categories/393760')
                row.update(sourceKey=market,freshOriginMarket=market,freshOriginId=key,freshOrigin='category',priceBasis='listed',
                  freshEvidence={'kind':'delivery-badge','priceKind':'ordinary','source':'text'},deliveryTypes=['로켓프레시'])
            raw=gzip.compress(json.dumps({'source':market,'data':data}).encode())
            post(action,raw,409)
            assert not list(queue.glob(sha(raw)+'*.gz'))
            rec={'id':key,'originalUrl':source,'landingUrl':source,'shortenUrl':'https://link.coupang.com/a/'+market}
            assert post('commit',{'rows':[dict(rec,landingUrl=dst if market=='returns' else dst+'9')]})['accepted']==[]
            assert post('commit',{'rows':[rec]})['accepted']==[key]
            assert post('index',{})['ready'][key]==[sha(source.encode())]
            assert post(action,raw,202)['receipt']==sha(raw)
            assert post(action,raw,202)['receipt']==sha(raw)
            assert len(list(queue.glob(sha(raw)+'*.gz')))==1
            if market=='returns':blocks['products']=[row]
            else:blocks[market]={'products':[row],'complete':True}
            (root/'catalogue.json').write_text(json.dumps(blocks))
            target=json.load(urllib.request.urlopen(url+'resolve.php?id='+key))
            assert target['url']==rec['shortenUrl'],(market,target)
        print('PHP preflight auth, four markets, invalid option rejection, duplicate upload, redirect: OK')
    finally:
        server.terminate()
        server.wait(timeout=5)
