import {
	IDataObject,
	IHookFunctions,
	INodeType,
	INodeTypeDescription,
	IWebhookFunctions,
	IWebhookResponseData,
} from 'n8n-workflow';

interface WebhookEndpointResponse extends IDataObject {
	id: string;
	url: string;
	event_types: string[];
	secret: string;
	is_active: boolean;
	created_at: string;
	updated_at: string;
}

interface WebhookPayload extends IDataObject {
	event: string;
	data: IDataObject;
	timestamp: string;
}

export class OrvionTrigger implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Orvion Trigger',
		name: 'orvionTrigger',
		icon: 'file:orvion.svg',
		group: ['trigger'],
		version: 1,
		subtitle: '={{$parameter["events"].join(", ")}}',
		description: 'Triggers when a payment event occurs (e.g., payment succeeded, failed). Eliminates polling loops.',
		defaults: {
			name: 'Orvion Trigger',
		},
		inputs: [],
		outputs: ['main'],
		credentials: [
			{
				name: 'orvionApi',
				required: true,
			},
		],
		webhooks: [
			{
				name: 'default',
				httpMethod: 'POST',
				responseMode: 'onReceived',
				path: 'webhook',
			},
		],
		properties: [
			{
				displayName: 'Events',
				name: 'events',
				type: 'multiOptions',
				required: true,
				default: ['billing.transaction.succeeded'],
				description: 'The events to listen to',
				options: [
					{
						name: 'Payment Succeeded',
						value: 'billing.transaction.succeeded',
						description: 'Triggered when a payment is confirmed on the blockchain',
					},
					{
						name: 'Payment Failed',
						value: 'billing.transaction.failed',
						description: 'Triggered when a payment fails',
					},
					{
						name: 'Payment Cancelled',
						value: 'billing.transaction.cancelled',
						description: 'Triggered when a payment is cancelled',
					},
				],
			},
			{
				displayName: 'Description',
				name: 'description',
				type: 'string',
				default: '',
				description: 'Optional description for this webhook endpoint (shown in Orvion dashboard)',
				placeholder: 'n8n workflow: Order Processing',
			},
		],
	};

	webhookMethods = {
		default: {
			/**
			 * Check if a webhook endpoint already exists for this n8n webhook URL.
			 */
			async checkExists(this: IHookFunctions): Promise<boolean> {
				const webhookUrl = this.getNodeWebhookUrl('default');
				const credentials = await this.getCredentials('orvionApi');
				const baseUrl = credentials.baseUrl as string;
				const apiKey = credentials.apiKey as string;

				try {
					// List all webhook endpoints and check if one matches our URL
					const response = await this.helpers.httpRequest({
						method: 'GET',
						url: `${baseUrl}/webhook-endpoints`,
						headers: {
							'X-API-Key': apiKey,
							'User-Agent': 'n8n-nodes-orvion/0.1.0',
						},
						json: true,
					}) as { endpoints: WebhookEndpointResponse[]; total: number };

					const existingEndpoint = response.endpoints.find(
						(ep: WebhookEndpointResponse) => ep.url === webhookUrl && ep.is_active
					);

					if (existingEndpoint) {
						// Store the endpoint ID for later use
						const webhookData = this.getWorkflowStaticData('node');
						webhookData.webhookEndpointId = existingEndpoint.id;
						return true;
					}

					return false;
				} catch (error) {
					// If we get an error (e.g., 404, network), assume it doesn't exist
					return false;
				}
			},

			/**
			 * Create a new webhook endpoint in Orvion.
			 */
			async create(this: IHookFunctions): Promise<boolean> {
				const webhookUrl = this.getNodeWebhookUrl('default');
				const events = this.getNodeParameter('events') as string[];
				const description = this.getNodeParameter('description', '') as string;
				const credentials = await this.getCredentials('orvionApi');
				const baseUrl = credentials.baseUrl as string;
				const apiKey = credentials.apiKey as string;

				try {
					const body: IDataObject = {
						url: webhookUrl,
						event_types: events,
					};

					if (description) {
						body.description = description;
					}

					const response = await this.helpers.httpRequest({
						method: 'POST',
						url: `${baseUrl}/webhook-endpoints`,
						headers: {
							'X-API-Key': apiKey,
							'Content-Type': 'application/json',
							'User-Agent': 'n8n-nodes-orvion/0.1.0',
						},
						body,
						json: true,
					}) as WebhookEndpointResponse;

					// Store the endpoint ID and secret for later use
					const webhookData = this.getWorkflowStaticData('node');
					webhookData.webhookEndpointId = response.id;
					webhookData.webhookSecret = response.secret;

					return true;
				} catch (error) {
					const errorMessage = error instanceof Error ? error.message : 'Unknown error';
					throw new Error(`Failed to register webhook endpoint with Orvion: ${errorMessage}`);
				}
			},

			/**
			 * Delete the webhook endpoint from Orvion.
			 */
			async delete(this: IHookFunctions): Promise<boolean> {
				const credentials = await this.getCredentials('orvionApi');
				const baseUrl = credentials.baseUrl as string;
				const apiKey = credentials.apiKey as string;

				const webhookData = this.getWorkflowStaticData('node');
				const endpointId = webhookData.webhookEndpointId as string;

				if (!endpointId) {
					// No endpoint ID stored, nothing to delete
					return true;
				}

				try {
					await this.helpers.httpRequest({
						method: 'DELETE',
						url: `${baseUrl}/webhook-endpoints/${endpointId}`,
						headers: {
							'X-API-Key': apiKey,
							'User-Agent': 'n8n-nodes-orvion/0.1.0',
						},
					});

					// Clear stored data
					delete webhookData.webhookEndpointId;
					delete webhookData.webhookSecret;

					return true;
				} catch (error) {
					// If endpoint is already gone (404), consider it a success
					if (error instanceof Error && error.message.includes('404')) {
						delete webhookData.webhookEndpointId;
						delete webhookData.webhookSecret;
						return true;
					}
					throw error;
				}
			},
		},
	};

	/**
	 * Handle incoming webhook events from Orvion.
	 */
	async webhook(this: IWebhookFunctions): Promise<IWebhookResponseData> {
		const req = this.getRequestObject();
		const body = this.getBodyData() as WebhookPayload;

		// Extract event data
		const eventName = body.event || req.headers['x-meshpay-event'] || 'unknown';
		const eventData = body.data || body;
		const timestamp = body.timestamp || new Date().toISOString();

		// Build output item with helpful fields
		const outputData: IDataObject = {
			// Event metadata
			event: eventName,
			timestamp,

			// Transaction data (flattened for easy access)
			...eventData,

			// Convenience fields for common workflow patterns
			charge_id: eventData.id || eventData.transaction_id,
			is_paid: eventName === 'billing.transaction.succeeded',
			is_failed: eventName === 'billing.transaction.failed',
			is_cancelled: eventName === 'billing.transaction.cancelled',
		};

		return {
			workflowData: [
				this.helpers.returnJsonArray([outputData]),
			],
		};
	}
}
