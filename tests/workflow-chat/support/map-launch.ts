import assert from "node:assert/strict";

export async function launchMap(endpoint: string, file: string, input: object) {
	async function post(route: string, body: object) {
		const response = await fetch(`${endpoint}${route}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
		assert.equal(response.ok, true, await response.clone().text());
		return response.json();
	}
	const preview = await post(`/api/scheduler/maps/${encodeURIComponent(file)}/launch-preview`, input);
	const result = await post(`/api/workflow/launches/${encodeURIComponent(preview.previewId)}/commit`, { approved: true });
	assert.equal(result.kind, "native");
	const response = await fetch(`${endpoint}/api/workflow/runs/${encodeURIComponent(result.runId)}`);
	assert.equal(response.ok, true, await response.clone().text());
	return response.json();
}
