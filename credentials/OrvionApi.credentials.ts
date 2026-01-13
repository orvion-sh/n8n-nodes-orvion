import {
	IAuthenticateGeneric,
	ICredentialTestRequest,
	ICredentialType,
	INodeProperties,
} from 'n8n-workflow';

export class OrvionApi implements ICredentialType {
	name = 'orvionApi';
	displayName = 'Orvion API';
	documentationUrl = 'https://docs.orvion.sh/api/authentication';
	properties: INodeProperties[] = [
		{
			displayName: 'API Key',
			name: 'apiKey',
			type: 'string',
			typeOptions: {
				password: true,
			},
			default: '',
			required: true,
			description: 'Your Orvion API key. Get it from the Orvion dashboard under Settings > API Keys.',
		},
		{
			displayName: 'Base URL',
			name: 'baseUrl',
			type: 'string',
			default: 'https://api.orvion.sh/v1',
			required: false,
			description: 'The Orvion API base URL. Defaults to production. Only override if testing with a local backend instance.',
		},
	];

	authenticate: IAuthenticateGeneric = {
		type: 'generic',
		properties: {
			headers: {
				'X-API-Key': '={{$credentials.apiKey}}',
				'Content-Type': 'application/json',
				'User-Agent': 'n8n-nodes-orvion/0.1.0',
			},
		},
	};

	test: ICredentialTestRequest = {
		request: {
			baseURL: '={{$credentials.baseUrl}}',
			url: '/health',
			method: 'GET',
			headers: {
				'X-API-Key': '={{$credentials.apiKey}}',
				'Content-Type': 'application/json',
			},
		},
	};
}
