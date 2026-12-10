namespace System.Threading.Tasks;

/// <summary>Represents an asynchronous operation.</summary>
public class Task
{
    public static Task CompletedTask { get; }
    public bool IsCompleted { get; }
    public static Task Delay(int millisecondsDelay) => CompletedTask;
    public static Task Run(System.Action action) => CompletedTask;
    public static Task WhenAll(params Task[] tasks) => CompletedTask;
    public static Task<TResult> FromResult<TResult>(TResult result) => default!;
}

/// <summary>Represents an asynchronous operation that can return a value.</summary>
public class Task<TResult> : Task
{
    public TResult Result { get; }
}

/// <summary>Provides an awaitable result of an asynchronous operation.</summary>
public readonly struct ValueTask { }

/// <summary>Provides a value type that wraps a Task&lt;TResult&gt; and a TResult.</summary>
public readonly struct ValueTask<TResult>
{
    public TResult Result { get; }
}
