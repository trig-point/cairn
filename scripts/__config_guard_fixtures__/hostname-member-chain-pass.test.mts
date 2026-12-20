const alpha = { beta: { gamma: "fixture" } };
const fixture = { client: { requests: "fixture" } };
const serverAddress = { machine: { name: "fixture" } };
const relayHost = fixture.client.requests;
const machineAddress = serverAddress.machine.name;
const rootRelativePath = "/control.example.com/";
const embeddedQuotePath = "a'//control.example.com/x";
export { machineAddress, relayHost };
void rootRelativePath;
void embeddedQuotePath;
// eslint-disable-next-line @typescript-eslint/no-unused-expressions
alpha.beta.gamma
