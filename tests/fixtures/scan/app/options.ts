const v = await kv.get(["a"], { consistency: "eventual" });
