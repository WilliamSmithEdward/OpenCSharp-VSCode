using System.Threading;
using System.Threading.Tasks;

namespace System.Net.Http;

/// <summary>Provides a class for sending HTTP requests and receiving HTTP responses from a resource identified by a URI.</summary>
public class HttpClient : System.IDisposable
{
    public HttpClient() { }
    public System.TimeSpan Timeout { get; set; }
    public Task<string> GetStringAsync(string? requestUri, CancellationToken cancellationToken = default) => default!;
    public Task<HttpResponseMessage> GetAsync(string? requestUri, CancellationToken cancellationToken = default) => default!;
    public Task<HttpResponseMessage> PostAsync(string? requestUri, HttpContent? content, CancellationToken cancellationToken = default) => default!;
    public Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken = default) => default!;
    public void Dispose() { }
}

public class HttpResponseMessage : System.IDisposable
{
    public bool IsSuccessStatusCode { get; }
    public int StatusCode { get; set; }
    public HttpContent Content { get; set; }
    public HttpResponseMessage EnsureSuccessStatusCode() => this;
    public void Dispose() { }
}

public class HttpRequestMessage : System.IDisposable
{
    public HttpRequestMessage() { }
    public HttpContent? Content { get; set; }
    public void Dispose() { }
}

public abstract class HttpContent : System.IDisposable
{
    public Task<string> ReadAsStringAsync(CancellationToken cancellationToken = default) => default!;
    public Task<byte[]> ReadAsByteArrayAsync(CancellationToken cancellationToken = default) => default!;
    public void Dispose() { }
}

public class StringContent : HttpContent
{
    public StringContent(string content) { }
}
