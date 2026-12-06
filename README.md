# Grazia Restaurant Backend

Node.js (Express) API that sits between the apps and ERPNext. Every order becomes an ERPNext Sales Order.
Apps never talk to this service directly. They go through Kong (port 8000).

## What it does

- Serves the menu from ERPNext (items, prices, images), cached for 30 seconds
- Creates orders and gives each a public order number (A1001, A1002, ...)
- Saves each order as a Sales Order in ERPNext (the order number is stored in `po_no`)
- Keeps payment status (PENDING, PAID, CANCELLED) separate from kitchen status (RECEIVED, PREPARING, READY, COMPLETED, CANCELLED)
- Protects staff routes with role keys sent in the `X-Staff-Key` header (cashier and kitchen); `X-Staff-Name` is optional
- Serves a read-only list of orders for the TV display (no prices, no staff data)
- Returns every error as `{ "error": { "code": "...", "message": "..." } }`

Endpoints, request bodies and sample responses are in the Documentation repo: `api/API-CONTRACT.md`.

## Requirements

- Docker Desktop
- ERPNext running at http://localhost:8080 (frappe_docker project)
- ERPNext company `Grazia`, price list `Standard Selling`, customer `Walk-in Customer`
- An ERPNext API key and secret for the backend

## Configuration

Create a file named `.env` in this folder. It is never committed (see `.gitignore`).

| Variable | Meaning |
|---|---|
| PORT | Port inside the container (3001) |
| ERPNEXT_URL | ERPNext address (set by docker-compose for the container) |
| ERPNEXT_API_KEY | ERPNext API key |
| ERPNEXT_API_SECRET | ERPNext API secret |
| ERPNEXT_COMPANY | `Grazia` |
| CASHIER_KEY | Secret for the cashier role |
| KITCHEN_KEY | Secret for the kitchen role |

Optional: ERPNEXT_WAREHOUSE (default `Stores - G3`), ERPNEXT_CUSTOMER, ERPNEXT_PRICE_LIST, ERPNEXT_SUBMIT_ORDERS, APP_TIMEZONE.

Never put real keys in chat, screenshots or GitHub.

## Run

The backend runs in Docker together with Kong. Run these in the `kong-gateway` repo folder.

    cd ~/projects/kong-gateway
    docker compose up -d --build

Check that it works:

    curl -s http://localhost:8000/api/v1/health
    curl -s http://localhost:8000/api/v1/menu

Orders are stored in `restaurant-backend/data/orders.json` (mounted into the container as `/data`).

## Shut down

    cd ~/projects/kong-gateway
    docker compose down

This stops Kong and the backend. Saved orders stay in `data/orders.json`. ERPNext has its own containers and is stopped separately.

## Common problems

| Problem | Cause and fix |
|---|---|
| `ERP_ORDER_FAILED` or authentication error | Wrong ERPNext key or secret, or ERPNext is not running at localhost:8080 |
| `no Route matched` from Kong | Kong reads `kong.yml` only at startup. Run `docker compose restart kong` |
| 502 from Kong | The backend container is not running. Run `docker compose ps` |
| 401 on staff routes | Missing or wrong `X-Staff-Key` |

## Tests

Positive and negative test cases and results are in the Documentation repo: `testing/TEST-LOG.md`. Bugs are in `testing/BUG-LOG.md`.
