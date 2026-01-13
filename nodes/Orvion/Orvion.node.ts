import {
	IDataObject,
	IExecuteFunctions,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
	IWebhookFunctions,
	IWebhookResponseData,
	NodeOperationError,
} from 'n8n-workflow';

// Fixed timeout: 10 minutes
const TIMEOUT_MS = 10 * 60 * 1000;

interface ChargeResponse extends IDataObject {
	id: string;
	charge_id: string;
	status: string;
	amount: string;
	currency: string;
	checkout_url?: string;
	tx_hash?: string;
	payer_address?: string;
	confirmed_at?: string;
	customer_ref?: string;
	resource_ref?: string;
	reference?: string;
	flow_id?: string;
	created_at: string;
	updated_at: string;
	is_paid: boolean;
	is_pending: boolean;
	is_failed: boolean;
}

interface CallbackPayload extends IDataObject {
	event: string;
	data: IDataObject;
	timestamp: string;
}

export class Orvion implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Orvion',
		name: 'orvion',
		icon: 'file:orvion.svg',
		group: ['transform'],
		version: 1,
		subtitle: '={{$parameter["waitForPayment"] ? "Create & wait for payment" : "Create charge"}}',
		description: 'Create a payment charge and optionally wait for payment completion. When "Wait for Payment" is enabled, the workflow pauses until the customer pays.',
		defaults: {
			name: 'Orvion',
		},
		inputs: ['main'],
		outputs: ['main', 'main', 'main'],
		outputNames: ['Success', 'Pending', 'Failed'],
		credentials: [
			{
				name: 'orvionApi',
				required: true,
			},
		],
		// Webhook configuration for Wait for Payment feature
		webhooks: [
			{
				name: 'default',
				httpMethod: 'POST',
				responseMode: 'onReceived',
				path: '={{ $nodeId }}',
				restartWebhook: true,
				isFullPath: true,
			},
		],
		properties: [
			{
				displayName: 'Wait for Payment',
				name: 'waitForPayment',
				type: 'boolean',
				default: false,
				description: 'When enabled, the workflow pauses after creating the charge and automatically resumes when the customer completes payment. This allows a single workflow to handle both charge creation and payment completion.',
			},
			{
				displayName: 'Amount',
				name: 'amount',
				type: 'number',
				typeOptions: {
					numberPrecision: 6,
				},
				default: 0.5,
				required: true,
				description: 'The charge amount (e.g., 0.50 for 50 cents)',
			},
			{
				displayName: 'Currency',
				name: 'currency',
				type: 'string',
				default: 'USDC',
				required: true,
				description: 'Currency code (e.g., USDC, EURC, USD)',
			},
			{
				displayName: 'Flow Slug',
				name: 'flowSlug',
				type: 'string',
				default: '',
				required: false,
				description: 'Billing flow slug for x402 payment configuration. If not provided, uses your organization\'s default receiver config.',
			},
			{
				displayName: 'Customer Reference',
				name: 'customerRef',
				type: 'string',
				default: '',
				required: false,
				description: 'Your internal customer ID or reference',
			},
			{
				displayName: 'Resource Reference',
				name: 'resourceRef',
				type: 'string',
				default: '',
				required: false,
				description: 'Identifies the protected resource being purchased (e.g., article:42, image:prompt-text)',
			},
			{
				displayName: 'Notify Email',
				name: 'notifyEmail',
				type: 'string',
				default: '',
				required: true,
				description: 'Email address to send the checkout URL to. The customer will receive an email with a link to complete payment.',
				placeholder: 'customer@example.com',
			},
		],
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const successItems: INodeExecutionData[] = [];
		const pendingItems: INodeExecutionData[] = [];
		const failedItems: INodeExecutionData[] = [];

		// Get static data for storing state across wait/resume
		const waitData = this.getWorkflowStaticData('node');

		const credentials = await this.getCredentials('orvionApi');
		const baseUrl = credentials.baseUrl as string;
		const apiKey = credentials.apiKey as string;

		for (let i = 0; i < items.length; i++) {
			try {
				const waitForPayment = this.getNodeParameter('waitForPayment', i, false) as boolean;
				const amount = this.getNodeParameter('amount', i) as number;
				const currency = this.getNodeParameter('currency', i) as string;
				const flowSlug = this.getNodeParameter('flowSlug', i, '') as string;
				const customerRef = this.getNodeParameter('customerRef', i, '') as string;
				const resourceRef = this.getNodeParameter('resourceRef', i, '') as string;
				const notifyEmail = this.getNodeParameter('notifyEmail', i, '') as string;

				const body: IDataObject = {
					amount: amount.toString(),
					currency,
				};

				if (flowSlug) body.flow_slug = flowSlug;
				if (customerRef) body.customer_ref = customerRef;
				if (resourceRef) body.resource_ref = resourceRef;
				if (notifyEmail) body.notify_email = notifyEmail;

				// If waitForPayment is enabled, add callback_url for webhook-based waiting
				if (waitForPayment) {
					// Get the resume URL and node ID to construct the proper callback URL
					// n8n requires the format: ${resumeUrl}/${nodeId} for waiting webhooks
					let callbackUrl: string | undefined;
					
					try {
						const resumeUrl = this.evaluateExpression('{{ $execution.resumeUrl }}', i) as string;
						const nodeId = this.evaluateExpression('{{ $nodeId }}', i) as string;
						
						if (resumeUrl && nodeId) {
							// The callback URL must include the nodeId for n8n to route it correctly
							callbackUrl = `${resumeUrl}/${nodeId}`;
						}
				} catch {
					// Expression evaluation failed - continue without callback URL
				}
					
				if (callbackUrl) {
					body.callback_url = callbackUrl;
				} else {
					// Cannot proceed without callback URL - payment completion would never resume the workflow
					throw new NodeOperationError(
						this.getNode(),
						'Wait for Payment requires a public webhook URL. Make sure n8n is accessible from the internet (not localhost). ' +
						'Alternatively, disable "Wait for Payment" and use the Orvion Trigger node in a separate workflow.',
						{ itemIndex: i },
					);
				}
				}

				// Create the charge
				const response = await this.helpers.httpRequest({
					method: 'POST',
					url: `${baseUrl}/charges`,
					headers: {
						'X-API-Key': apiKey,
						'Content-Type': 'application/json',
						'User-Agent': 'n8n-nodes-orvion/0.1.0',
					},
					body,
					json: true,
				}) as IDataObject;

				// Add convenience fields
				const charge: ChargeResponse = {
					...(response as ChargeResponse),
					charge_id: response.id as string,
					is_paid: response.status === 'succeeded',
					is_pending: response.status === 'pending',
					is_failed: ['failed', 'expired', 'cancelled'].includes(response.status as string),
				};

				// If waitForPayment is enabled and charge is pending, pause execution
				if (waitForPayment && charge.is_pending) {
					// Store state for when we resume
					waitData.waitingForPayment = true;
					waitData.chargeId = charge.id;

					// Calculate timeout date (fixed 10 minute timeout)
					const waitUntil = new Date(Date.now() + TIMEOUT_MS);

					// Put execution to wait until timeout or webhook callback is received
					await this.putExecutionToWait(waitUntil);

					// This code won't be reached until the workflow resumes via webhook
					// When it resumes, the webhook() method handles the callback data
					return [this.getInputData()];
				}

				const item: INodeExecutionData = {
					json: charge,
					pairedItem: { item: i },
				};

				// Route based on status
				if (charge.is_paid) {
					// Payment already succeeded (rare for new charges)
					successItems.push(item);
				} else if (charge.is_pending) {
					// Charge created, awaiting payment (most common)
					pendingItems.push(item);
				} else {
					// Charge failed/expired/cancelled
					failedItems.push(item);
				}
			} catch (error) {
				if (this.continueOnFail()) {
					failedItems.push({
						json: {
							error: error instanceof Error ? error.message : 'Unknown error',
							is_paid: false,
							is_pending: false,
							is_failed: true,
						},
						pairedItem: { item: i },
					});
					continue;
				}
				throw error;
			}
		}

		// Return 3 outputs: [Success, Pending, Failed]
		return [successItems, pendingItems, failedItems];
	}

	/**
	 * Webhook handler for Wait for Payment feature.
	 * Called when the payment callback is received from Orvion.
	 */
	async webhook(this: IWebhookFunctions): Promise<IWebhookResponseData> {
		const req = this.getRequestObject();
		const callbackData = req.body as CallbackPayload;

		// Extract payment data from callback
		const eventName = callbackData.event || 'unknown';
		const paymentData = callbackData.data || callbackData;

		// Build output with convenience fields
		const outputData: ChargeResponse = {
			...paymentData,
			id: (paymentData.id as string) || '',
			charge_id: (paymentData.id as string) || '',
			status: (paymentData.status as string) || '',
			amount: (paymentData.amount as string) || '',
			currency: (paymentData.currency as string) || '',
			created_at: (paymentData.created_at as string) || '',
			updated_at: (paymentData.updated_at as string) || '',
			is_paid: eventName === 'billing.transaction.succeeded',
			is_pending: false,
			is_failed: eventName === 'billing.transaction.failed',
		};

		// Return success response to Orvion and resume workflow with payment data
		return {
			webhookResponse: JSON.stringify({ success: true, message: 'Callback received' }),
			workflowData: [
				// Route to appropriate output based on payment status
				outputData.is_paid ? [{ json: outputData }] : [],  // Success output
				[],  // Pending output (not used on callback)
				outputData.is_failed ? [{ json: outputData }] : [],  // Failed output
			],
		};
	}
}
