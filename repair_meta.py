import hashlib, time, subprocess, json, base64, tempfile, os, re, sqlite3, shutil, sys
SECRET='185Hcomic3PAPP7R'; UA='Mozilla/5.0 (Linux; Android 9; V1938CT Build/PQ3A.190705.11211812; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/91.0.4472.114 Safari/537.36'
DOMAINS=['www.cdngwc.net','www.cdngwc.cc','www.cdnhjk.net','www.cdngwc.club']
PROXY='http://127.0.0.1:30808'
DB=r'F:/Hthings/BENZI/.gallery/library.db'

def decrypt_cookie(host):
    import ctypes, ctypes.wintypes as wt
    class BLOB(ctypes.Structure): _fields_=[('cbData',wt.DWORD),('pbData',ctypes.POINTER(ctypes.c_char))]
    conn=sqlite3.connect(DB); row=conn.execute('SELECT cookies_enc FROM browser_site_login WHERE host=?',(host,)).fetchone(); conn.close()
    if not row: return ''
    data=row[0]
    bin_=BLOB(len(data),ctypes.cast(ctypes.create_string_buffer(data),ctypes.POINTER(ctypes.c_char))); out=BLOB()
    if not ctypes.windll.crypt32.CryptUnprotectData(ctypes.byref(bin_),None,None,None,None,0x1,ctypes.byref(out)): return ''
    try: return ctypes.string_at(out.pbData,out.cbData).decode('utf-8','replace')
    finally: ctypes.windll.kernel32.LocalFree(out.pbData)

def jm_album(aid, cookie):
    ts=str(int(time.time())); token=hashlib.md5((ts+SECRET).encode()).hexdigest()
    for domain in DOMAINS:
        url=f'https://{domain}/album?id={aid}'
        cmd=['curl','-sS','-L','--max-time','25','--connect-timeout','8','-A',UA,'-H',f'token: {token}','-H',f'tokenparam: {ts},2.1.13','-H',f'cookie: {cookie}','-w','\n%{http_code}','--proxy',PROXY,url]
        r=subprocess.run(cmd,capture_output=True); text=r.stdout.decode('utf-8','replace'); body,_,code=text.rpartition('\n')
        if code.strip()!='200' or not body.strip(): continue
        try:
            raw=json.loads(body); ct=base64.b64decode(raw['data'])
            d=tempfile.mkdtemp(); ip=os.path.join(d,'in'); op=os.path.join(d,'out'); open(ip,'wb').write(ct)
            keyhex=hashlib.md5((ts+SECRET).encode()).hexdigest().encode().hex()
            p=subprocess.run(['openssl','enc','-d','-aes-256-ecb','-K',keyhex,'-in',ip,'-out',op],capture_output=True)
            if p.returncode!=0: continue
            return json.loads(open(op,'rb').read())
        except Exception as e:
            continue
    return None

def nhentai_album(gid, cookie):
    url=f'https://nhentai.net/api/v2/galleries/{gid}'
    cmd=['curl','-sS','-L','--max-time','25','--connect-timeout','8','-A','Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36','-H',f'cookie: {cookie}','--proxy',PROXY,url]
    r=subprocess.run(cmd,capture_output=True)
    try: return json.loads(r.stdout.decode('utf-8','replace'))
    except Exception: return None

def main(apply=False):
    conn=sqlite3.connect(DB,timeout=20); conn.execute('PRAGMA busy_timeout=20000')
    rows=conn.execute("SELECT id,title,note FROM archives WHERE deleted_at IS NULL ORDER BY added_at DESC").fetchall()
    jm_cookie=decrypt_cookie('18comic.vip'); nh_cookie=decrypt_cookie('nhentai.net')
    ok=0; fail=[]; adds=0
    ALIASES={'chinese':'中文','full color':'全彩','english':'英文','japanese':'日文'}
    for aid_archive,title,note in rows:
        m=re.search(r'https?://(?:18comic\.vip|jmcomic[^/]*|comic18[^/]*)/(?:album|photo)/(\d+)', note or '')
        if m:
            album_id=int(m.group(1)); obj=jm_album(album_id,jm_cookie)
            if not obj: fail.append((aid_archive,'18comic',album_id)); continue
            per={}
            for field,label in [('author','作者'),('works','作品'),('actors','角色')]:
                for value in obj.get(field) or []:
                    if isinstance(value,str) and value.strip(): per.setdefault(label,[]).append(value.strip())
            for value in obj.get('tags') or []:
                if isinstance(value,str) and value.strip():
                    name=value.strip(); name={'chinese':'中文','full color':'全彩','english':'英文','japanese':'日文'}.get(name.lower(),name)
                    per.setdefault('语言' if name in ('中文','英文','日文') else '其他' if name=='全彩' else 'tag',[]).append(name)
            if apply:
                for old,new in ALIASES.items():
                    oldrow=conn.execute('SELECT id FROM tags WHERE name=?',(old,)).fetchone()
                    if oldrow:
                        conn.execute('DELETE FROM archive_tags WHERE archive_id=? AND tag_id=?',(aid_archive,oldrow[0]))
                for label,values in per.items():
                    for name in values:
                        t=conn.execute('SELECT id FROM tags WHERE name=? AND deleted_at IS NULL',(name,)).fetchone()
                        if t: tid=t[0]
                        else:
                            cur=conn.execute('INSERT INTO tags(name,category,weight) VALUES(?,?,100)',(name,label)); tid=cur.lastrowid
                        if not conn.execute('SELECT 1 FROM archive_tags WHERE archive_id=? AND tag_id=?',(aid_archive,tid)).fetchone():
                            conn.execute('INSERT INTO archive_tags(archive_id,tag_id) VALUES(?,?)',(aid_archive,tid)); adds+=1
                # 备注统一成作品页规范链接
                canonical=f'https://18comic.vip/album/{album_id}/'
                newnote=note or ''
                newnote=re.sub(r'https?://[^\s]*18comic[^\s]*|https?://(?:jmcomic|comic18)[^\s]*',canonical,newnote) if re.search(r'https?://',newnote) else f'源：{canonical}'
                if canonical not in newnote: newnote=f'源：{canonical}'
                conn.execute('UPDATE archives SET note=? WHERE id=?',(newnote,aid_archive))
            ok+=1; print('JM ok',aid_archive,album_id,obj.get('name','')[:30], {k:len(v) for k,v in per.items()})
            time.sleep(0.4); continue
        m=re.search(r'nhentai\.net/g/(\d+)',note or '')
        if m:
            gid=m.group(1); obj=nhentai_album(gid,nh_cookie)
            if not obj: fail.append((aid_archive,'nhentai',gid)); continue
            per={}
            for tag in obj.get('tags') or []:
                t=tag.get('type') or 'tag'; name=tag.get('name') or ''
                label={'artist':'作者','parody':'作品','character':'角色','language':'语言','group':'社团','category':'分类'}.get(t,'tag')
                per.setdefault(label,[]).append(name)
            if apply:
                for old,new in ALIASES.items():
                    oldrow=conn.execute('SELECT id FROM tags WHERE name=?',(old,)).fetchone()
                    if oldrow:
                        conn.execute('DELETE FROM archive_tags WHERE archive_id=? AND tag_id=?',(aid_archive,oldrow[0]))
                for label,values in per.items():
                    for name in values:
                        if not name: continue
                        t=conn.execute('SELECT id FROM tags WHERE name=? AND deleted_at IS NULL',(name,)).fetchone()
                        tid=t[0] if t else conn.execute('INSERT INTO tags(name,category,weight) VALUES(?,?,100)',(name,label)).lastrowid
                        if not conn.execute('SELECT 1 FROM archive_tags WHERE archive_id=? AND tag_id=?',(aid_archive,tid)).fetchone():
                            conn.execute('INSERT INTO archive_tags(archive_id,tag_id) VALUES(?,?)',(aid_archive,tid)); adds+=1
                conn.execute('UPDATE archives SET note=? WHERE id=?',(f'源：https://nhentai.net/g/{gid}/',aid_archive))
            ok+=1; print('NH ok',aid_archive,gid,obj.get('title',{}).get('pretty','')[:30],{k:len(v) for k,v in per.items()})
            time.sleep(0.4); continue
        m=re.search(r'exhentai\.org/g/(\d+)/(\w+)',note or '')
        if m: fail.append((aid_archive,'exhentai',m.group(1)))
    if apply: conn.commit()
    print('RESULT ok=',ok,'fail=',len(fail),'tag_adds=',adds,'apply=',apply)
    for f in fail: print('FAIL',f)
    conn.close()

if __name__=='__main__':
    main(apply='--apply' in sys.argv)
