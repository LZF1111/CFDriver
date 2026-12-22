from .easyfoam import EasyFoamAdapter
from .foamagent import FoamAgentAdapter
from .chatcfd import ChatCFDAdapter
from .coding_agent import CodingAgentAdapter

ADAPTERS = {
    "easyfoam": EasyFoamAdapter,
    "foamagent": FoamAgentAdapter,
    "chatcfd": ChatCFDAdapter,
    "coding-agent": CodingAgentAdapter,
}


def create_adapter(name: str, *args, **kwargs):
    try:
        adapter = ADAPTERS[name]
    except KeyError as exc:
        raise ValueError(f"unknown evaluation adapter: {name}") from exc
    return adapter(*args, **kwargs)


__all__ = ["EasyFoamAdapter", "FoamAgentAdapter", "ChatCFDAdapter", "create_adapter"]
