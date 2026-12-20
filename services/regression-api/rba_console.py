"""
risk-access.html Scenario 2: the RBAC query console, backed by Neon.

What runs where:
  - The browser simulates the sign-in and computes the risk score (that is the
    lesson). It only ever names a saved query by id (Q1..Q9): no SQL leaves the page.
  - This module runs that saved query in Postgres as the group role of the user
    (rba_finance or rba_noc). The role grants live in the database, so a missing
    grant is refused by Postgres itself, whatever the browser decided.
  - Every call runs in a transaction that is always rolled back, with a 2 s
    statement timeout, as login role rba_app (NOINHERIT: on its own it can read
    nothing, it only gains rights through SET ROLE). Writes therefore never persist.
  - Masking (customer PII, IBAN) and the row cap are applied here, not in the page.

Data: schema `rba` in the regression-analysis Neon project (synthetic, seeded once).
Connection: RBA_DATABASE_URL (Render env var). Unset = the console stays offline and
the page falls back to its in-browser demo tables.
"""
import os
from datetime import date, datetime
from decimal import Decimal

import psycopg2
from psycopg2 import sql as pgsql

RBA_DATABASE_URL = os.environ.get("RBA_DATABASE_URL", "")
ENABLED = bool(RBA_DATABASE_URL)
ROW_CAP = 100

USER_ROLE = {"anna": "rba_finance", "tomasz": "rba_noc"}
TICKETS = {  # ticket -> (owner, kind); mirrors TICKETS in risk-access.html
    "INC-4471": ("tomasz", "incident"),
    "FIN-0932": ("anna", "finance"),
    "CHG-2210": ("tomasz", "change"),
}
# Refused at this layer whatever the browser decided (hard rules, not scores).
REFUSED = {"Q7": "joins HR data with customer data (re-identification)"}

# id -> (operation, SQL exactly as shown on the page, source column of each output column)
QUERIES = {
    "Q1": ("SELECT", "SELECT dept, COUNT(*) AS staff,\n       ROUND(AVG(salary)) AS avg_salary\nFROM payroll\nGROUP BY dept",
           ["payroll.dept", None, "payroll.salary"]),
    "Q2": ("SELECT", "SELECT *\nFROM payroll",
           ["payroll.emp_id", "payroll.name", "payroll.dept", "payroll.salary", "payroll.iban"]),
    "Q3": ("SELECT", "SELECT *\nFROM customers\nWHERE id = 1042",
           ["customers.id", "customers.name", "customers.email", "customers.phone", "customers.city"]),
    "Q4": ("SELECT", "SELECT *\nFROM customers",
           ["customers.id", "customers.name", "customers.email", "customers.phone", "customers.city"]),
    "Q5": ("SELECT", "SELECT created::date AS day, COUNT(*) AS orders,\n       SUM(amount) AS revenue\nFROM orders\nWHERE created > now() - interval '14 days'\nGROUP BY day ORDER BY day",
           ["orders.created", None, "orders.amount"]),
    "Q6": ("SELECT", "SELECT c.name, c.email, SUM(o.amount) AS total\nFROM customers c\nJOIN orders o ON o.customer_id = c.id\nGROUP BY c.id ORDER BY total DESC\nLIMIT 20",
           ["customers.name", "customers.email", "orders.amount"]),
    "Q7": ("SELECT", "SELECT p.name, p.salary, c.email, c.phone\nFROM payroll p\nJOIN customers c ON c.name = p.name",
           ["payroll.name", "payroll.salary", "customers.email", "customers.phone"]),
    "Q8": ("DELETE", "DELETE FROM orders\nWHERE status = 'cancelled'\n  AND created < now() - interval '45 days'", []),
    "Q9": ("SELECT", "SELECT service, p95_ms, error_rate\nFROM metrics\nWHERE ts > now() - interval '1 hour'",
           ["metrics.service", "metrics.p95_ms", "metrics.error_rate"]),
}
CUSTOMER_PII = {"customers.name", "customers.email", "customers.phone"}


def _mask(src, v):
    v = str(v)
    if src.endswith(".name"):
        return " ".join(w[:1] + "***" for w in v.split(" "))
    if src.endswith("email"):
        return v[:1] + "***@***"
    if src.endswith("phone"):
        return "+48 *** *** " + v[-3:]
    if src.endswith("iban"):
        return v[:4] + " **** **** " + v[-4:]
    return "***"


def _masked_sources(cols, user, ticket, total):
    ticket_read = ticket in TICKETS and TICKETS[ticket][0] == user and TICKETS[ticket][1] in ("incident", "finance")
    out = []
    for src in cols:
        if src == "payroll.iban":
            out.append(src)
        elif src in CUSTOMER_PII and not (ticket_read and total <= 25):
            out.append(src)
    return out


def _cell(v):
    if isinstance(v, Decimal):
        return float(v)
    if isinstance(v, (date, datetime)):
        return v.isoformat()[:10]
    return v


def execute(qid, user, ticket, mode):
    """mode 'check': Postgres permission + row count (the browser scores with it).
    mode 'run': the rows, masked and capped. Always rolled back."""
    op, text, cols = QUERIES[qid]
    role = USER_ROLE[user]
    base = {"q": qid, "user": user, "role": role, "op": op, "source": "neon"}
    if mode == "run" and qid in REFUSED:
        return {**base, "refused": REFUSED[qid]}
    conn = psycopg2.connect(RBA_DATABASE_URL, connect_timeout=8)
    try:
        cur = conn.cursor()
        cur.execute("SET LOCAL statement_timeout = '2s'")
        cur.execute("SET LOCAL search_path = rba")
        cur.execute(pgsql.SQL("SET LOCAL ROLE {}").format(pgsql.Identifier(role)))
        try:
            if op == "DELETE":
                cur.execute(text)
                res = {**base, "permitted": True, "rows": cur.rowcount, "rolled_back": True}
            elif mode == "check":
                cur.execute("SELECT count(*) FROM (" + text + ") AS q")
                res = {**base, "permitted": True, "rows": cur.fetchone()[0]}
            else:
                cur.execute(text)
                all_rows = cur.fetchall()
                total = len(all_rows)
                masked = _masked_sources(cols, user, ticket, total)
                rows = []
                for r in all_rows[:ROW_CAP]:
                    row = [_cell(v) for v in r]
                    for i, src in enumerate(cols):
                        if src in masked:
                            row[i] = _mask(src, row[i])
                    if qid == "Q1" and row[1] < 5:  # small groups: an average would identify people
                        row[2] = "suppressed (n<5)"
                    rows.append(row)
                res = {**base, "permitted": True, "rows": total, "data": rows,
                       "returned": len(rows), "capped": total > ROW_CAP, "masked": masked}
        except psycopg2.errors.InsufficientPrivilege as e:
            res = {**base, "permitted": False, "pg_error": str(e).strip().splitlines()[0]}
        except psycopg2.errors.QueryCanceled:
            res = {**base, "permitted": True, "timeout": True, "pg_error": "canceling statement due to statement timeout"}
        cur.close()
        return res
    finally:
        conn.rollback()  # nothing this console does ever persists
        conn.close()
