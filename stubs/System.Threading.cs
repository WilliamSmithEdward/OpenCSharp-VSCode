using System.Threading.Tasks;

namespace System.Threading
{
    /// <summary>Propagates notification that operations should be canceled.</summary>
    public readonly struct CancellationToken
    {
        public static CancellationToken None { get; }
        public bool IsCancellationRequested { get; }
        public bool CanBeCanceled { get; }
        public void ThrowIfCancellationRequested() { }
    }

    /// <summary>Signals to a CancellationToken that it should be canceled.</summary>
    public class CancellationTokenSource : System.IDisposable
    {
        public CancellationTokenSource() { }
        public CancellationTokenSource(int millisecondsDelay) { }
        public CancellationToken Token { get; }
        public void Cancel() { }
        public Task CancelAsync() => Task.CompletedTask;
        public void Dispose() { }
    }

    /// <summary>Limits the number of threads that can access a resource or pool of resources concurrently.</summary>
    public class SemaphoreSlim : System.IDisposable
    {
        public SemaphoreSlim(int initialCount) { }
        public int CurrentCount { get; }
        public void Wait() { }
        public Task WaitAsync(CancellationToken cancellationToken = default) => Task.CompletedTask;
        public int Release(int releaseCount = 1) => 0;
        public void Dispose() { }
    }

    /// <summary>Provides a mutual exclusion lock introduced in .NET 9.</summary>
    public sealed class Lock
    {
        public bool IsHeldByCurrentThread { get; }
        public void Enter() { }
        public bool TryEnter() => false;
        public void Exit() { }
        public System.IDisposable EnterScope() => default!;
    }

    /// <summary>Provides a periodic timer that enables waiting asynchronously for timer ticks.</summary>
    public sealed class PeriodicTimer : System.IDisposable
    {
        public PeriodicTimer(System.TimeSpan period) { }
        public ValueTask<bool> WaitForNextTickAsync(CancellationToken cancellationToken = default) => default;
        public void Dispose() { }
    }

    /// <summary>Provides atomic operations for variables that are shared by multiple threads.</summary>
    public static class Interlocked
    {
        public static int Increment(ref int location) => 0;
        public static int Decrement(ref int location) => 0;
        public static int Exchange(ref int location1, int value) => 0;
        public static int CompareExchange(ref int location1, int value, int comparand) => 0;
    }
}

namespace System.Collections.Concurrent
{
    /// <summary>Represents a thread-safe collection of key/value pairs that can be accessed by multiple threads concurrently.</summary>
    public class ConcurrentDictionary<TKey, TValue>
    {
        public int Count { get; }
        public TValue this[TKey key] { get => default!; set { } }
        public bool TryAdd(TKey key, TValue value) => false;
        public bool TryGetValue(TKey key, out TValue value) { value = default!; return false; }
        public bool TryRemove(TKey key, out TValue value) { value = default!; return false; }
        public TValue GetOrAdd(TKey key, TValue value) => value;
    }

    public class ConcurrentQueue<T>
    {
        public int Count { get; }
        public bool IsEmpty { get; }
        public void Enqueue(T item) { }
        public bool TryDequeue(out T result) { result = default!; return false; }
    }

    public class ConcurrentBag<T>
    {
        public int Count { get; }
        public bool IsEmpty { get; }
        public void Add(T item) { }
        public bool TryTake(out T result) { result = default!; return false; }
    }
}

namespace System.Diagnostics
{
    /// <summary>Provides a set of methods and properties that you can use to accurately measure elapsed time.</summary>
    public class Stopwatch
    {
        public bool IsRunning { get; }
        public long ElapsedMilliseconds { get; }
        public System.TimeSpan Elapsed { get; }
        public void Start() { }
        public void Stop() { }
        public void Restart() { }
        public void Reset() { }
        public static Stopwatch StartNew() => new();
        public static long GetTimestamp() => 0;
        public static System.TimeSpan GetElapsedTime(long startingTimestamp) => default;
    }

    public static class Debug
    {
        public static void WriteLine(string? message) { }
        public static void Assert(bool condition, string? message = null) { }
    }

    public enum ActivityKind { Internal, Server, Client, Producer, Consumer }
    public enum ActivityStatusCode { Unset, Ok, Error }

    /// <summary>Represents an operation with context to be used for logging and distributed tracing.</summary>
    public class Activity : System.IDisposable
    {
        public static Activity? Current { get; set; }
        public string OperationName { get; }
        public string DisplayName { get; set; }
        public string? Id { get; }
        public string? ParentId { get; }
        public Activity? Parent { get; }
        public ActivityKind Kind { get; }
        public ActivityStatusCode Status { get; }
        public string? StatusDescription { get; }
        public bool IsAllDataRequested { get; set; }
        public System.DateTime StartTimeUtc { get; }
        public System.TimeSpan Duration { get; }
        public Activity(string operationName) { }
        public Activity Start() => this;
        public void Stop() { }
        public void Dispose() { }
        public Activity SetTag(string key, object? value) => this;
        public Activity AddTag(string key, object? value) => this;
        public Activity AddBaggage(string key, string? value) => this;
        public string? GetBaggageItem(string key) => null;
        public Activity SetStatus(ActivityStatusCode code, string? description = null) => this;
    }

    /// <summary>Provides APIs to create and start <see cref="Activity"/> objects and to register <see cref="ActivityListener"/> objects.</summary>
    public sealed class ActivitySource : System.IDisposable
    {
        public string Name { get; }
        public string? Version { get; }
        public ActivitySource(string name, string? version = "") { }
        public Activity? StartActivity(string name = "", ActivityKind kind = ActivityKind.Internal) => null;
        public bool HasListeners() => false;
        public void Dispose() { }
        public static void AddActivityListener(ActivityListener listener) { }
    }

    public sealed class ActivityListener : System.IDisposable
    {
        public void Dispose() { }
    }
}
