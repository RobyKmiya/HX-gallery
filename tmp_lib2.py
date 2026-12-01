import sqlite3
p = r"F:\Hthings\BENZI\.gallery\library.db"
con = sqlite3.connect("file:"+p.replace("\\","/")+"?mode=ro", uri=True)
cur = con.cursor()
cur.execute("SELECT id, rel_path, file_name FROM archives WHERE deleted_at IS NULL LIMIT 5")
for r in cur.fetchall(): print(r)
