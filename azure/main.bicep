// Mano's endpoint and the public copy of mano.js. Deploy to its own resource
// group, so the app has no access to anything else.
targetScope = 'resourceGroup'

@description('Short prefix for resource names: lowercase letters and digits.')
@minLength(3)
@maxLength(10)
param name string = 'mano'
param location string = resourceGroup().location

@description('The site Mano answers from, e.g. https://www.example.org')
param siteOrigin string
param siteName string
param siteAbout string = ''
param contactPath string = '/contact'

@description('Other addresses of the same site that may ask questions.')
param otherOrigins array = []

@description('The most to spend on the AI in a calendar month, in US dollars.')
param monthlyUsd string = '10'
param model string = 'claude-haiku-5-5'
param documents bool = false

@description('Starter programme: the most all sponsored sites together can spend in a month, in US dollars. 0 turns it off.')
param programmeUsd string = '0'

var suffix = uniqueString(resourceGroup().id)
var storeName = toLower('${name}${suffix}')
var publicName = toLower('${name}js${take(suffix, 11)}')
var roles = {
  storageBlobDataOwner: 'b7e6dc6d-f1e8-4753-8033-0f276bb0955b'
  keyVaultSecretsUser: '4633458b-17de-408a-b874-0445c86b69e6'
}

resource store 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: storeName
  location: location
  kind: 'StorageV2'
  sku: { name: 'Standard_LRS' }
  properties: {
    allowBlobPublicAccess: false
    allowSharedKeyAccess: false
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
  }

  resource blobs 'blobServices' = {
    name: 'default'

    resource deployments 'containers' = { name: 'deployments' }
    resource ledger 'containers' = { name: 'mano' }
  }
}

// Separate from the ledger because this account allows anonymous reads.
resource publicFiles 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: publicName
  location: location
  kind: 'StorageV2'
  sku: { name: 'Standard_LRS' }
  properties: {
    allowBlobPublicAccess: true
    allowSharedKeyAccess: false
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
  }

  resource blobs 'blobServices' = {
    name: 'default'
    properties: {
      cors: {
        corsRules: [
          {
            allowedOrigins: ['*']
            allowedMethods: ['GET', 'HEAD']
            allowedHeaders: ['*']
            exposedHeaders: []
            maxAgeInSeconds: 86400
          }
        ]
      }
    }

    resource js 'containers' = {
      name: 'mano'
      properties: { publicAccess: 'Blob' }
    }
  }
}

resource vault 'Microsoft.KeyVault/vaults@2023-07-01' = {
  name: '${name}-${suffix}'
  location: location
  properties: {
    tenantId: subscription().tenantId
    sku: { family: 'A', name: 'standard' }
    enableRbacAuthorization: true
    enableSoftDelete: true
  }
}

resource logs 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
  name: '${name}-logs'
  location: location
  properties: {
    sku: { name: 'PerGB2018' }
    retentionInDays: 30
    workspaceCapping: { dailyQuotaGb: 1 }
  }
}

resource insights 'Microsoft.Insights/components@2020-02-02' = {
  name: '${name}-insights'
  location: location
  kind: 'web'
  properties: {
    Application_Type: 'web'
    WorkspaceResourceId: logs.id
  }
}

resource plan 'Microsoft.Web/serverfarms@2024-04-01' = {
  name: '${name}-plan'
  location: location
  kind: 'functionapp'
  sku: { tier: 'FlexConsumption', name: 'FC1' }
  properties: { reserved: true }
}

resource app 'Microsoft.Web/sites@2024-04-01' = {
  name: '${name}-api-${suffix}'
  location: location
  kind: 'functionapp,linux'
  identity: { type: 'SystemAssigned' }
  properties: {
    serverFarmId: plan.id
    httpsOnly: true
    functionAppConfig: {
      deployment: {
        storage: {
          type: 'blobContainer'
          value: '${store.properties.primaryEndpoints.blob}deployments'
          authentication: { type: 'SystemAssignedIdentity' }
        }
      }
      scaleAndConcurrency: {
        maximumInstanceCount: 40
        instanceMemoryMB: 512
      }
      runtime: { name: 'node', version: '22' }
    }
    siteConfig: {
      minTlsVersion: '1.2'
      ftpsState: 'Disabled'
      appSettings: [
        { name: 'AzureWebJobsStorage__accountName', value: store.name }
        { name: 'APPLICATIONINSIGHTS_CONNECTION_STRING', value: insights.properties.ConnectionString }
        { name: 'ANTHROPIC_API_KEY', value: '@Microsoft.KeyVault(SecretUri=${vault.properties.vaultUri}secrets/anthropic-api-key)' }
        { name: 'ANTHROPIC_MODEL', value: model }
        { name: 'MANO_STORE_URL', value: '${store.properties.primaryEndpoints.blob}mano' }
        { name: 'MANO_SITE_ORIGIN', value: siteOrigin }
        { name: 'MANO_OTHER_ORIGINS', value: join(otherOrigins, ',') }
        { name: 'MANO_SITE_NAME', value: siteName }
        { name: 'MANO_SITE_ABOUT', value: siteAbout }
        { name: 'MANO_CONTACT_PATH', value: contactPath }
        { name: 'MANO_MONTHLY_USD', value: monthlyUsd }
        { name: 'MANO_PROGRAMME_USD', value: programmeUsd }
        { name: 'MANO_DOCUMENTS', value: documents ? 'on' : 'off' }
      ]
    }
  }
}

resource storeRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(store.id, app.id, roles.storageBlobDataOwner)
  scope: store
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.storageBlobDataOwner)
    principalId: app.identity.principalId
    principalType: 'ServicePrincipal'
  }
}

resource vaultRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(vault.id, app.id, roles.keyVaultSecretsUser)
  scope: vault
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.keyVaultSecretsUser)
    principalId: app.identity.principalId
    principalType: 'ServicePrincipal'
  }
}

output endpoint string = 'https://${app.properties.defaultHostName}/api/mano'
output storeUrl string = '${store.properties.primaryEndpoints.blob}mano'
output appName string = app.name
output vaultName string = vault.name
output publicAccount string = publicFiles.name
output scriptBase string = '${publicFiles.properties.primaryEndpoints.blob}mano'
