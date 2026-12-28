from app.db.connection import asyncpg_dsn


def test_prisma_only_parameters_are_removed():
    url = "postgresql://dev:devpass@db:5432/margins?sslmode=require&schema=public&connection_limit=5"
    assert asyncpg_dsn(url) == "postgresql://dev:devpass@db:5432/margins?sslmode=require"
