"""Throwaway local stand-in for Supabase (auth + REST) over a scratch local Postgres.
Local verification only. Never points at a hosted project."""
import base64, hashlib, json, os, re, time, uuid
import jwt, psycopg, uvicorn
from psycopg_pool import ConnectionPool
from starlette.applications import Starlette
from starlette.concurrency import run_in_threadpool
from starlette.middleware import Middleware
from starlette.middleware.cors import CORSMiddleware
from starlette.responses import JSONResponse, Response
from starlette.routing import Route

DSN = os.environ["FAKE_DSN"]; assert "/var/run/postgresql" in DSN or "127.0.0.1" in DSN
SECRET = "local-throwaway-secret-local-throwaway-secret"
pool = ConnectionPool(DSN, min_size=1, max_size=20, open=False)
_types: dict = {}

def coltype(cur, table, col):
    if (table, col) not in _types:
        cur.execute("select attname, format_type(atttypid, atttypmod) from pg_attribute where attrelid=%s::regclass and attnum>0 and not attisdropped", (f"public.{table}",))
        for n, t in cur.fetchall(): _types[(table, n)] = t
    if (table, col) not in _types: raise Bad(400, "42703", f"column {table}.{col} does not exist")
    return _types[(table, col)]

class Bad(Exception):
    def __init__(s, status, code, msg): s.status, s.code, s.msg = status, code, msg

def split_top(s):
    out, d, cur, q = [], 0, "", False
    for ch in s:
        if ch == '"': q = not q
        if not q:
            if ch == "(": d += 1
            if ch == ")": d -= 1
            if ch == "," and d == 0: out.append(cur); cur = ""; continue
        cur += ch
    if cur: out.append(cur)
    return out

def ident(x):
    if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", x): raise Bad(400, "PGRST100", f"bad identifier {x}")
    return x

def unq(v): return v[1:-1].replace('\\"', '"') if len(v) > 1 and v[0] == v[-1] == '"' else v

OPS = {"eq": "=", "neq": "<>", "gt": ">", "gte": ">=", "lt": "<", "lte": "<=", "like": "like", "ilike": "ilike"}
def cond(cur, table, a, col, expr, args):
    neg = False
    if expr.startswith("not."): neg, expr = True, expr[4:]
    op, _, val = expr.partition("."); t = coltype(cur, table, ident(col))
    if op in ("like", "ilike"): args.append(unq(val).replace("*", "%")); sql = f"{a}.{col}::text {op} %s"
    elif op in OPS: args.append(unq(val)); sql = f"{a}.{col} {OPS[op]} %s::{t}"
    elif op == "is":
        if val not in ("null", "true", "false"): raise Bad(400, "PGRST100", "bad is")
        sql = f"{a}.{col} is {val}"
    elif op == "in":
        vals = [unq(v) for v in split_top(val[1:-1])]; args.append(vals); sql = f"{a}.{col} = any(%s::{t.split('(')[0]}[])"
    elif op == "cs": args.append(val); sql = f"{a}.{col} @> %s::{t}"
    else: raise Bad(400, "PGRST100", f"harness: op {op} not supported")
    return f"not ({sql})" if neg else sql

def logic(cur, table, a, s, joiner, args):
    parts = []
    for p in split_top(s[1:-1]):
        m = re.match(r"(not\.)?(and|or)(\(.*\))$", p)
        if m: x = logic(cur, table, a, m[3], m[2], args); parts.append(f"not {x}" if m[1] else x)
        else: c, _, e = p.partition("."); parts.append(cond(cur, table, a, c, e, args))
    return "(" + f" {joiner} ".join(parts) + ")"

def fk(cur, a, b):
    cur.execute("""select att.attname, ref.attname from pg_constraint c
      join pg_attribute att on att.attrelid=c.conrelid and att.attnum=c.conkey[1]
      join pg_attribute ref on ref.attrelid=c.confrelid and ref.attnum=c.confkey[1]
      where c.contype='f' and c.conrelid=%s::regclass and c.confrelid=%s::regclass""", (f"public.{a}", f"public.{b}"))
    return cur.fetchone()

def sel(cur, table, a, s, n):
    parts = []
    for f in split_top(re.sub(r"\s+", "", s or "*")):
        m = re.match(r"(?:(\w+):)?(\w+)(?:!\w+)*\((.*)\)$", f)
        if m:
            name, rel, sub = m[1] or m[2], ident(m[2]), m[3]; n[0] += 1; r = f"r{n[0]}"; inner = sel(cur, rel, r, sub, n)
            k = fk(cur, table, rel)
            if k: q = f"(select {inner} from public.{rel} {r} where {r}.{k[1]}={a}.{k[0]})"
            else:
                k = fk(cur, rel, table)
                if not k: raise Bad(400, "PGRST200", f"no relationship {table}->{rel}")
                q = f"(select coalesce(jsonb_agg({inner}),'[]'::jsonb) from public.{rel} {r} where {r}.{k[0]}={a}.{k[1]})"
            parts.append(f"jsonb_build_object('{name}', {q})")
        elif f == "*": parts.append(f"to_jsonb({a}.*)")
        else:
            al, _, c = f.rpartition(":"); coltype(cur, table, ident(c)); parts.append(f"jsonb_build_object('{ident(al or c)}', {a}.{c})")
    return " || ".join(parts)

def rest(method, table, q, headers, body):
    tok = headers.get("authorization", "").removeprefix("Bearer ") or headers.get("apikey", "")
    try: claims = jwt.decode(tok, SECRET, algorithms=["HS256"], options={"verify_aud": False})
    except jwt.PyJWTError: return 401, {"code": "PGRST301", "message": "JWT invalid", "details": None, "hint": None}, {}
    role = claims.get("role", "anon"); assert role in ("anon", "authenticated", "service_role")
    pref = headers.get("prefer", ""); single = "vnd.pgrst.object" in headers.get("accept", "")
    with pool.connection() as con, con.cursor() as cur:
        table = ident(table); qs = dict(q)
        try:
            coltype(cur, table, "__x") if False else None
            cur.execute("select to_regclass(%s)", (f"public.{table}",))
            if cur.fetchone()[0] is None: raise Bad(404, "PGRST205", f"Could not find the table 'public.{table}' in the schema cache")
            cur.execute(f"set local role {role}"); cur.execute("select set_config('request.jwt.claims',%s,true)", (json.dumps(claims),))
            args, wh = [], []
            for k, v in q:
                if k in ("select", "order", "limit", "offset", "columns", "on_conflict"): continue
                wh.append(logic(cur, table, "t", v, k, args) if k in ("or", "and") else cond(cur, table, "t", k, v, args))
            where = " where " + " and ".join(wh) if wh else ""; hdr = {}; n = [0]; s = sel(cur, table, "t", qs.get("select"), n)
            if method in ("GET", "HEAD"):
                o = []
                for p in filter(None, qs.get("order", "").split(",")):
                    b = p.split("."); coltype(cur, table, ident(b[0])); d = "desc" if "desc" in b else "asc"
                    o.append(f"t.{b[0]} {d}" + (" nulls last" if "nullslast" in b else " nulls first" if "nullsfirst" in b else ""))
                sql = f"select {s} from public.{table} t{where}" + (" order by " + ",".join(o) if o else "")
                if qs.get("limit"): sql += f" limit {int(qs['limit'])}"
                if qs.get("offset"): sql += f" offset {int(qs['offset'])}"
                cur.execute(sql, args); rows = [r[0] for r in cur.fetchall()]; status = 200
                if "count=exact" in pref:
                    cur.execute(f"select count(*) from public.{table} t{where}", args); tot = cur.fetchone()[0]
                    hdr["content-range"] = f"0-{max(len(rows)-1,0)}/{tot}" if rows else f"*/{tot}"
            else:
                if method == "POST":
                    rs = body if isinstance(body, list) else [body]; cols = sorted({k for r in rs for k in r})
                    for c in cols: coltype(cur, table, c) if (table, c) in _types or coltype(cur, table, c) else None
                    cl = ",".join(map(ident, cols)); conf = ""
                    if "resolution=" in pref:
                        tgt = qs.get("on_conflict") or "id"; [ident(c) for c in tgt.split(",")]
                        up = ",".join(f"{c}=excluded.{c}" for c in cols if c not in tgt.split(","))
                        conf = f" on conflict ({tgt}) do " + ("nothing" if "ignore-duplicates" in pref or not up else "update set " + up)
                    sql = f"with t as (insert into public.{table} ({cl}) select {cl} from jsonb_populate_recordset(null::public.{table}, %s::jsonb){conf} returning *) select {s} from t"
                    a2 = [json.dumps(rs)]; status = 201
                    if not cols: raise Bad(400, "PGRST", "empty insert")
                    # returning * needs SELECT rights exactly like return=representation does
                elif method == "PATCH":
                    cols = sorted(body); [coltype(cur, table, ident(c)) for c in cols]; cl = ",".join(cols)
                    sql = f"with t as (update public.{table} t set ({cl}) = row({','.join('x.'+c for c in cols)}) from jsonb_populate_record(null::public.{table}, %s::jsonb) x{where} returning t.*) select {s} from t"
                    a2 = [json.dumps(body)] + args; status = 200
                elif method == "DELETE": sql = f"with t as (delete from public.{table} t{where} returning t.*) select {s} from t"; a2 = args; status = 200
                else: raise Bad(405, "x", "method")
                if "return=representation" in pref: cur.execute(sql, a2); rows = [r[0] for r in cur.fetchall()]
                else:
                    cur.execute(sql.replace(f"select {s} from t", "select 1 from t") if n[0] == 0 else sql, a2); rows = cur.fetchall(); 
                if "count=exact" in pref: hdr["content-range"] = f"*/{len(rows)}"
                if "return=representation" not in pref: return (201 if method == "POST" else 204), None, hdr
            if single:
                if len(rows) != 1:
                    con.rollback(); return 406, {"code": "PGRST116", "message": "JSON object requested, multiple (or no) rows returned", "details": f"The result contains {len(rows)} rows", "hint": None}, {}
                rows = rows[0]
            return status, rows, hdr
        except Bad as e: con.rollback(); return e.status, {"code": e.code, "message": e.msg, "details": None, "hint": None}, {}
        except psycopg.Error as e:
            con.rollback(); c = e.sqlstate or "XX000"
            st = 409 if c in ("23505", "23503") else 403 if c == "42501" else 400
            return st, {"code": c, "message": e.diag.message_primary or str(e), "details": e.diag.message_detail, "hint": e.diag.message_hint}, {}

# optional fault injection: POST /__fault {"method":"POST","table":"pantry_items","times":1,"when":"before|after"}
FAULTS: list = []; LOG: list = []
async def rest_ep(req):
    t = req.path_params["table"]; raw = await req.body(); body = json.loads(raw) if raw else None
    if req.method not in ("GET", "HEAD"): LOG.append([req.method, t, str(req.url.query)[:200]])
    f = next((f for f in FAULTS if f["method"] == req.method and f["table"] == t and f["times"] > 0), None)
    if f: f["times"] -= 1
    boom = JSONResponse({"code": "XX000", "message": "injected fault", "details": None, "hint": None}, 500)
    if f and f.get("when", "before") == "before": return boom
    st, data, hdr = await run_in_threadpool(rest, req.method, t, req.query_params.multi_items(), req.headers, body)
    if f: return boom
    if data is None: return Response(status_code=st, headers=hdr)
    return Response("" if req.method == "HEAD" else json.dumps(data, default=str), st, {**hdr, "content-type": "application/json"})
async def fault(req): FAULTS[:] = await req.json(); return JSONResponse(FAULTS)
async def log(req):
    out = list(LOG)
    if req.method == "DELETE": LOG.clear()
    return JSONResponse(out)

def user_json(u):
    return {"id": str(u[0]), "aud": "authenticated", "role": "authenticated", "email": u[1] or "", "is_anonymous": u[2], "user_metadata": u[3] or {}, "app_metadata": {"provider": "email"}, "created_at": u[4].isoformat(), "updated_at": u[4].isoformat(), "identities": [], "email_confirmed_at": u[4].isoformat() if u[1] else None}
UQ = "select id,email,is_anonymous,raw_user_meta_data,created_at,encrypted_password from auth.users where "
def session(u):
    now = int(time.time()); at = jwt.encode({"sub": str(u[0]), "aud": "authenticated", "role": "authenticated", "email": u[1] or "", "is_anonymous": u[2], "iat": now, "exp": now + 86400, "session_id": str(uuid.uuid4()), "user_metadata": u[3] or {}}, SECRET, "HS256")
    return {"access_token": at, "token_type": "bearer", "expires_in": 86400, "expires_at": now + 86400, "refresh_token": "rt-" + str(u[0]), "user": user_json(u)}
def h(p): return hashlib.sha256(p.encode()).hexdigest()
def auth(method, path, q, headers, b):
    with pool.connection() as con, con.cursor() as cur:
        def one(w, *a): cur.execute(UQ + w, a); return cur.fetchone()
        if path == "signup":
            e = b.get("email"); i = uuid.uuid4()
            cur.execute("insert into auth.users(id,email,is_anonymous,raw_user_meta_data,encrypted_password) values(%s,%s,%s,%s,%s)", (i, e, not e, json.dumps(b.get("data") or {}), h(b.get("password") or "")))
            return 200, session(one("id=%s", i))
        if path == "token":
            u = one("id=%s", b["refresh_token"][3:]) if q.get("grant_type") == "refresh_token" else one("email=%s and encrypted_password=%s", b.get("email"), h(b.get("password", "")))
            return (200, session(u)) if u else (400, {"code": 400, "error_code": "invalid_credentials", "msg": "Invalid login credentials"})
        if path == ".well-known/jwks.json": return 200, {"keys": []}
        if path == "logout": return 204, None
        try: c = jwt.decode(headers.get("authorization", "").removeprefix("Bearer "), SECRET, algorithms=["HS256"], options={"verify_aud": False})
        except jwt.PyJWTError: return 401, {"code": 401, "error_code": "bad_jwt", "msg": "invalid JWT"}
        uid = path.rsplit("/", 1)[1] if path.startswith("admin/users/") and c.get("role") == "service_role" else c.get("sub") if path == "user" else None
        if not uid: return 404, {"msg": "harness: not supported " + path}
        if method == "PUT":
            d = b.get("data") or b.get("user_metadata")
            if d: cur.execute("update auth.users set raw_user_meta_data=coalesce(raw_user_meta_data,'{}'::jsonb)||%s::jsonb where id=%s", (json.dumps(d), uid))
            if b.get("email"): cur.execute("update auth.users set email=%s,is_anonymous=false,encrypted_password=%s where id=%s", (b["email"], h(b.get("password") or ""), uid))
        u = one("id=%s", uid); return (200, user_json(u) if path == "user" else user_json(u)) if u else (403, {"code": 403, "error_code": "user_not_found", "msg": "no user"})
async def auth_ep(req):
    raw = await req.body(); st, d = await run_in_threadpool(auth, req.method, req.path_params["p"], dict(req.query_params), req.headers, json.loads(raw) if raw else {})
    return Response(status_code=st) if d is None else JSONResponse(d, st)

from contextlib import asynccontextmanager
@asynccontextmanager
async def life(app): pool.open(); yield; pool.close()
app = Starlette(lifespan=life, routes=[Route("/__fault", fault, methods=["POST"]), Route("/__log", log, methods=["GET", "DELETE"]), Route("/rest/v1/{table}", rest_ep, methods=["GET", "HEAD", "POST", "PATCH", "DELETE"]), Route("/auth/v1/{p:path}", auth_ep, methods=["GET", "POST", "PUT"])],
    middleware=[Middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"], expose_headers=["*"])])
if __name__ == "__main__": uvicorn.run(app, host="127.0.0.1", port=int(os.environ["FAKE_PORT"]), log_level="warning")
