namespace System.Collections.Generic;

/// <summary>Exposes the enumerator, which supports a simple iteration over a collection of a specified type.</summary>
public interface IEnumerable<out T>
{
    IEnumerator<T> GetEnumerator();
}

public interface IEnumerator<out T> : System.IDisposable
{
    T Current { get; }
    bool MoveNext();
    void Reset();
}

public interface ICollection<T> : IEnumerable<T>
{
    int Count { get; }
    bool IsReadOnly { get; }
    void Add(T item);
    void Clear();
    bool Contains(T item);
    bool Remove(T item);
}

public interface IReadOnlyCollection<out T> : IEnumerable<T>
{
    int Count { get; }
}

public interface IReadOnlyList<out T> : IReadOnlyCollection<T>
{
    T this[int index] { get; }
}

public interface IList<T> : ICollection<T>
{
    T this[int index] { get; set; }
    int IndexOf(T item);
    void Insert(int index, T item);
    void RemoveAt(int index);
}

/// <summary>Represents a strongly typed list of objects that can be accessed by index.</summary>
public class List<T> : IList<T>, IReadOnlyList<T>
{
    public List() { }
    public List(IEnumerable<T> collection) { }
    public List(int capacity) { }
    public int Count { get; }
    public bool IsReadOnly { get; }
    public T this[int index] { get => default!; set { } }
    public void Add(T item) { }
    public void AddRange(IEnumerable<T> collection) { }
    public void Clear() { }
    public bool Contains(T item) => false;
    public bool Exists(System.Predicate<T> match) => false;
    public T? Find(System.Predicate<T> match) => default;
    public List<T> FindAll(System.Predicate<T> match) => new();
    public void ForEach(System.Action<T> action) { }
    public int IndexOf(T item) => -1;
    public void Insert(int index, T item) { }
    public bool Remove(T item) => false;
    public int RemoveAll(System.Predicate<T> match) => 0;
    public void RemoveAt(int index) { }
    public void Sort() { }
    public T[] ToArray() => System.Array.Empty<T>();
    public IEnumerator<T> GetEnumerator() => default!;
}

public interface IDictionary<TKey, TValue> : ICollection<KeyValuePair<TKey, TValue>>
{
    TValue this[TKey key] { get; set; }
    ICollection<TKey> Keys { get; }
    ICollection<TValue> Values { get; }
    void Add(TKey key, TValue value);
    bool ContainsKey(TKey key);
    bool Remove(TKey key);
    bool TryGetValue(TKey key, out TValue value);
}

public interface IReadOnlyDictionary<TKey, TValue> : IReadOnlyCollection<KeyValuePair<TKey, TValue>>
{
    TValue this[TKey key] { get; }
    IEnumerable<TKey> Keys { get; }
    IEnumerable<TValue> Values { get; }
    bool ContainsKey(TKey key);
    bool TryGetValue(TKey key, out TValue value);
}

/// <summary>Represents a collection of keys and values.</summary>
public class Dictionary<TKey, TValue> : IDictionary<TKey, TValue>, IReadOnlyDictionary<TKey, TValue>
{
    public Dictionary() { }
    public int Count { get; }
    public bool IsReadOnly { get; }
    public TValue this[TKey key] { get => default!; set { } }
    public ICollection<TKey> Keys { get; }
    public ICollection<TValue> Values { get; }
    public void Add(TKey key, TValue value) { }
    public void Add(KeyValuePair<TKey, TValue> item) { }
    public void Clear() { }
    public bool Contains(KeyValuePair<TKey, TValue> item) => false;
    public bool ContainsKey(TKey key) => false;
    public bool Remove(TKey key) => false;
    public bool Remove(KeyValuePair<TKey, TValue> item) => false;
    public bool TryGetValue(TKey key, out TValue value) { value = default!; return false; }
    public IEnumerator<KeyValuePair<TKey, TValue>> GetEnumerator() => default!;
}

/// <summary>Represents a set of values.</summary>
public class HashSet<T> : ICollection<T>
{
    public HashSet() { }
    public int Count { get; }
    public bool IsReadOnly { get; }
    public bool Add(T item) => false;
    void ICollection<T>.Add(T item) { }
    public void Clear() { }
    public bool Contains(T item) => false;
    public bool Remove(T item) => false;
    public IEnumerator<T> GetEnumerator() => default!;
}

public readonly struct KeyValuePair<TKey, TValue>
{
    public KeyValuePair(TKey key, TValue value) { Key = key; Value = value; }
    public TKey Key { get; }
    public TValue Value { get; }
}

/// <summary>Represents a first-in, first-out collection of objects.</summary>
public class Queue<T> : IEnumerable<T>
{
    public Queue() { }
    public int Count { get; }
    public void Enqueue(T item) { }
    public T Dequeue() => default!;
    public bool TryDequeue(out T result) { result = default!; return false; }
    public T Peek() => default!;
    public void Clear() { }
    public IEnumerator<T> GetEnumerator() => default!;
}

/// <summary>Represents a variable size last-in-first-out (LIFO) collection of instances.</summary>
public class Stack<T> : IEnumerable<T>
{
    public Stack() { }
    public int Count { get; }
    public void Push(T item) { }
    public T Pop() => default!;
    public bool TryPop(out T result) { result = default!; return false; }
    public T Peek() => default!;
    public void Clear() { }
    public IEnumerator<T> GetEnumerator() => default!;
}

/// <summary>Exposes an enumerator that provides asynchronous iteration over values of a specified type.</summary>
public interface IAsyncEnumerable<out T>
{
    IAsyncEnumerator<T> GetAsyncEnumerator(System.Threading.CancellationToken cancellationToken = default);
}

public interface IAsyncEnumerator<out T> : System.IAsyncDisposable
{
    T Current { get; }
    System.Threading.Tasks.ValueTask<bool> MoveNextAsync();
}
