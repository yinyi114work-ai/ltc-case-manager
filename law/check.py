from bs4 import BeautifulSoup
import requests,hashlib,json,pathlib,sys,re
sources={'給付辦法':'https://law.moj.gov.tw/LawClass/LawAll.aspx?pcode=L0070059','長照人員認證':'https://1966.gov.tw/LTC/lp-7609-207.html','長照人員資格':'https://1966.gov.tw/LTC/lp-7608-207-1-20.html','照顧服務人員相關函釋':'https://1966.gov.tw/LTC/cp-7615-87882-207.html'}
base=pathlib.Path(__file__).with_name('baseline.json')
old=json.loads(base.read_text()) if base.exists() else {}
new={}
for name,url in sources.items():
 try:
  r=requests.get(url,timeout=40);r.raise_for_status()
  s=BeautifulSoup(r.content.decode('utf8'),'html.parser')
  assert name in s.title.get_text()
  items=[t.get_text(strip=True)+t.get('href','') for t in s.select('.law-article,.ga-track-link') if t.get_text(strip=True)] if name=='給付辦法' else [a.get_text(strip=True)+a['href'] for a in s.select('a[href]') if re.search(r'cp-76|dl-|Download|\.pdf',a['href'],re.I)]
  assert len(items)>0
  new[name]=hashlib.sha256(str(sorted(items)).encode()).hexdigest()
  print(name,len(items),'一致' if new[name]==old.get(name) else '需檢視',url,flush=True)
 except Exception as e:print(name,'讀取失敗',repr(e))
if '--approve' in sys.argv and len(new)==len(sources):base.write_text(json.dumps(new,ensure_ascii=False,indent=2))
elif len(new)!=len(sources) or old!=new:sys.exit(1)
