import re, subprocess, sqlite3, sys, time
from urllib.parse import unquote_plus
DB=r'F:/Hthings/BENZI/.gallery/library.db'; PROXY='http://127.0.0.1:30808'
COOKIE='ipb_member_id=10140726; ipb_pass_hash=89ae35b93379ccb7119ed306255bec16; sl=dm_1; sk=9bh5f359x53aj9e2hni1a33487w5; igneous=h1of8msi7wj5k1x0'
COOKIE='ipb_member_id=10140726; ipb_pass_hash=89ae35b93379ccb7119ed306255bec16; sl=dm_1; sk=9bh5f359x53aj9e2hni1a33487w5; igneous=h1ofm8msi7wj5k1x0'
UA='Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36'
LABEL={'artist':'作者','female':'女性','male':'男性','language':'语言','parody':'作品','character':'角色','group':'社团','mixed':'混合','other':'其他','reclass':'分类','uploader':'上传者','cosplayer':'cosplayer'}
def fetch(url):
    r=subprocess.run(['curl','-sS','-L','--ssl-no-revoke','--max-time','30','--proxy',PROXY,'-A',UA,'-H',f'Cookie: {COOKIE}',url],capture_output=True)
    return r.stdout.decode('utf-8','replace')
def main(apply=False):
    conn=sqlite3.connect(DB,timeout=20); conn.execute('PRAGMA busy_timeout=20000')
    rows=conn.execute("SELECT id,note FROM archives WHERE deleted_at IS NULL AND note LIKE '%exhentai.org/g/%'").fetchall()
    ok=0; adds=0
    for aid,note in rows:
        m=re.search(r'exhentai\.org/g/(\d+)/(\w+)',note or '')
        if not m: continue
        html=fetch(f'https://exhentai.org/g/{m.group(1)}/{m.group(2)}/')
        if 'taglist' not in html: print('FAIL',aid,'no taglist',len(html)); continue
        per={}
        for raw in re.findall(r'href="https?://(?:e-hentai|exhentai)\.org/tag/([^"?#]+)',html):
            val=unquote_plus(raw)
            if ':' in val:
                ns,name=val.split(':',1)
                per.setdefault(LABEL.get(ns.lower(),'tag'),[]).append(name.strip())
        up=re.search(r'<div id="gdn">.*?<a[^>]*>([^<]+)</a>',html,re.S)
        if up: per.setdefault('上传者',[]).append(up.group(1).strip())
        if apply:
            for label,values in per.items():
                for name in values:
                    if not name: continue
                    t=conn.execute('SELECT id FROM tags WHERE name=? AND deleted_at IS NULL',(name,)).fetchone()
                    tid=t[0] if t else conn.execute('INSERT INTO tags(name,category,weight) VALUES(?,?,100)',(name,label)).lastrowid
                    if not conn.execute('SELECT 1 FROM archive_tags WHERE archive_id=? AND tag_id=?',(aid,tid)).fetchone():
                        conn.execute('INSERT INTO archive_tags(archive_id,tag_id) VALUES(?,?)',(aid,tid)); adds+=1
        print('EH ok',aid,m.group(1),{k:len(v) for k,v in per.items()})
        ok+=1; time.sleep(0.8)
    if apply: conn.commit()
    print('RESULT ok=',ok,'adds=',adds,'apply=',apply)
    conn.close()
if __name__=='__main__': main(apply='--apply' in sys.argv)
