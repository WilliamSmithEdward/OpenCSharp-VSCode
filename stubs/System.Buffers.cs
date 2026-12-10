namespace System
{
    /// <summary>Provides a type-safe and memory-safe representation of a contiguous region of arbitrary memory.</summary>
    public readonly ref struct Span<T>
    {
        public int Length { get; }
        public bool IsEmpty { get; }
        public ref T this[int index] => throw new NotImplementedException();
        public Span<T> Slice(int start) => default;
        public Span<T> Slice(int start, int length) => default;
        public void Clear() { }
        public void Fill(T value) { }
        public T[] ToArray() => Array.Empty<T>();
    }

    /// <summary>Provides a type-safe and memory-safe read-only representation of a contiguous region of arbitrary memory.</summary>
    public readonly ref struct ReadOnlySpan<T>
    {
        public int Length { get; }
        public bool IsEmpty { get; }
        public ReadOnlySpan<T> Slice(int start) => default;
        public ReadOnlySpan<T> Slice(int start, int length) => default;
        public T[] ToArray() => Array.Empty<T>();
    }

    /// <summary>Represents a contiguous region of memory.</summary>
    public readonly struct Memory<T>
    {
        public int Length { get; }
        public bool IsEmpty { get; }
        public Span<T> Span { get; }
        public Memory<T> Slice(int start) => default;
        public Memory<T> Slice(int start, int length) => default;
    }

    /// <summary>Represents a contiguous region of memory, similar to ReadOnlySpan&lt;T&gt;.</summary>
    public readonly struct ReadOnlyMemory<T>
    {
        public int Length { get; }
        public bool IsEmpty { get; }
        public ReadOnlySpan<T> Span { get; }
        public ReadOnlyMemory<T> Slice(int start) => default;
        public ReadOnlyMemory<T> Slice(int start, int length) => default;
    }

    /// <summary>Combines the hash code for multiple values into a single hash code.</summary>
    public struct HashCode
    {
        public static int Combine<T1>(T1 value1) => 0;
        public static int Combine<T1, T2>(T1 value1, T2 value2) => 0;
        public static int Combine<T1, T2, T3>(T1 value1, T2 value2, T3 value3) => 0;
        public void Add<T>(T value) { }
        public int ToHashCode() => 0;
    }
}

namespace System.Buffers
{
    /// <summary>Provides a resource pool that enables reusing instances of arrays.</summary>
    public abstract class ArrayPool<T>
    {
        public static ArrayPool<T> Shared { get; }
        public abstract T[] Rent(int minimumLength);
        public abstract void Return(T[] array, bool clearArray = false);
    }
}
