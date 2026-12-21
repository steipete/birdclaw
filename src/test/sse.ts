export function sseFrame(value: unknown) {
	return `data: ${JSON.stringify(value)}\n\n`;
}

export function streamResponse(text: string) {
	return new Response(
		new ReadableStream({
			start(controller) {
				controller.enqueue(new TextEncoder().encode(text));
				controller.close();
			},
		}),
	);
}
