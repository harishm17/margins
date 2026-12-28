"""Tests for embedding generation and vector search."""
from unittest.mock import AsyncMock, MagicMock

import pytest

from app.services.embeddings import generator
from app.services.embeddings.generator import (
    EMBEDDING_DIMENSIONS,
    LocalEmbedder,
    embedding_text,
    generate_embeddings,
    generate_query_embedding,
    reset_embedder,
)


@pytest.fixture(autouse=True)
def _fresh_embedder():
    reset_embedder()
    yield
    reset_embedder()


class FakeTextEmbedding:
    """Stands in for fastembed.TextEmbedding: documents get 1.0s, queries 2.0s."""

    def __init__(self, *args, **kwargs):
        self.calls = []

    def embed(self, texts, batch_size=32):
        self.calls.append(("embed", list(texts), batch_size))
        for _ in texts:
            yield MagicMock(tolist=lambda: [1.0] * EMBEDDING_DIMENSIONS)

    def query_embed(self, text):
        self.calls.append(("query", text))
        yield MagicMock(tolist=lambda: [2.0] * EMBEDDING_DIMENSIONS)


class TestLocalEmbedder:
    @pytest.mark.asyncio
    async def test_documents_and_queries_use_different_paths(self):
        fake = FakeTextEmbedding()
        embedder = LocalEmbedder("model")
        embedder._model = fake
        generator._embedder = embedder

        docs = await generate_embeddings(["a", "b"])
        query = await generate_query_embedding("question")

        assert docs == [[1.0] * EMBEDDING_DIMENSIONS] * 2
        assert query == [2.0] * EMBEDDING_DIMENSIONS
        assert fake.calls[0][0] == "embed" and fake.calls[1] == ("query", "question")


class TestEmbeddingText:
    def test_heading_comes_first_and_the_text_follows(self):
        assert embedding_text("Ch 6 > 6.2 Operant", "Rats pressed a lever.\n\\# of presses rose.") == "Ch 6 > 6.2 Operant\n\nRats pressed a lever.\n# of presses rose."

    def test_null_bytes_are_dropped(self):
        assert embedding_text("A\x00B", "te\x00xt") == "AB\n\ntext"


class TestVectorSize:
    @pytest.mark.asyncio
    async def test_wrong_size_documents_are_rejected(self):
        embedder = MagicMock(name="openai-like")
        embedder.name = "text-embedding-3-small"
        embedder.embed_documents = AsyncMock(return_value=[[0.1] * 1536])
        generator._embedder = embedder
        with pytest.raises(ValueError, match=r"vector\(384\)"):
            await generate_embeddings(["a"])

