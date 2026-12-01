import sqlite3
p = r"F:\Hthings\BENZI\.gallery\library.db"
con = sqlite3.connect("file:"+p.replace("\\","/")+"?mode=ro", uri=True)
cur = con.cursor()
cur.execute("SELECT name FROM sqlite_master WHERE type='table'")
print([r[0] for r in cur.fetchall()])
cur.execute("PRAGMA table_info(archives)")
print([r[1] for r in cur.fetchall()])
