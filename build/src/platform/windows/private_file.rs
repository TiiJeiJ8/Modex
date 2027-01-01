//! Private files restricted to the current Windows user.
use std::{
    fs::{self, File, OpenOptions},
    io,
    os::windows::{
        fs::{MetadataExt, OpenOptionsExt},
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::Path,
    ptr,
};
use windows_sys::Win32::{
    Security::{
        ACL_REVISION, AddAccessAllowedAce,
        Authorization::{SE_FILE_OBJECT, SetSecurityInfo},
        DACL_SECURITY_INFORMATION, GetTokenInformation, InitializeAcl,
        PROTECTED_DACL_SECURITY_INFORMATION, SECURITY_MAX_SID_SIZE, TOKEN_QUERY, TOKEN_USER,
        TokenUser,
    },
    Storage::FileSystem::{
        FILE_ALL_ACCESS, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT,
        FILE_GENERIC_READ, FILE_GENERIC_WRITE, WRITE_DAC,
    },
    System::Threading::{GetCurrentProcess, OpenProcessToken},
};

// Only Modex-managed secrets use this path. PEMs supplied with --key belong
// to the caller and keep their own access policy.
pub fn open(path: &Path) -> io::Result<File> {
    let file = OpenOptions::new()
        .read(true)
        .access_mode(FILE_GENERIC_READ | WRITE_DAC)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    if file.metadata()?.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(io::Error::other("Unexpected link in Modex private storage"));
    }
    Ok(file)
}

pub fn create(path: &Path) -> io::Result<File> {
    let file = OpenOptions::new()
        .write(true)
        .access_mode(FILE_GENERIC_WRITE | WRITE_DAC)
        .share_mode(0)
        .create_new(true)
        .open(path)?;
    // The file stays empty and exclusively open until the DACL is protected.
    if let Err(error) = restrict(&file) {
        drop(file);
        let _ = fs::remove_file(path);
        return Err(error);
    }
    Ok(file)
}

pub fn restrict(file: &File) -> io::Result<()> {
    let mut token = ptr::null_mut();
    // SAFETY: OpenProcessToken returns a handle owned by this call on success.
    let token = unsafe {
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
            return Err(io::Error::last_os_error());
        }
        OwnedHandle::from_raw_handle(token)
    };
    // TOKEN_USER includes a pointer to a SID inside the same aligned buffer.
    const SID_SIZE: usize = SECURITY_MAX_SID_SIZE as usize;
    let mut user = [0u64; (size_of::<TOKEN_USER>() + SID_SIZE).div_ceil(8)];
    let mut size = 0;
    let mut acl_buffer = [0u32;
        (size_of::<windows_sys::Win32::Security::ACL>()
            + size_of::<windows_sys::Win32::Security::ACCESS_ALLOWED_ACE>()
            + SID_SIZE)
            .div_ceil(4)];
    let acl = acl_buffer.as_mut_ptr().cast();
    // SAFETY: the buffers stay alive through SetSecurityInfo. All lengths are
    // in bytes and each output is used only after its API returned success.
    let error = unsafe {
        if GetTokenInformation(
            token.as_raw_handle(),
            TokenUser,
            user.as_mut_ptr().cast(),
            size_of_val(&user) as u32,
            &mut size,
        ) == 0
        {
            return Err(io::Error::last_os_error());
        }
        let sid = (*user.as_ptr().cast::<TOKEN_USER>()).User.Sid;
        if InitializeAcl(acl, size_of_val(&acl_buffer) as u32, ACL_REVISION) == 0
            || AddAccessAllowedAce(acl, ACL_REVISION, FILE_ALL_ACCESS, sid) == 0
        {
            return Err(io::Error::last_os_error());
        }
        SetSecurityInfo(
            file.as_raw_handle(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            ptr::null_mut(),
            ptr::null_mut(),
            acl,
            ptr::null(),
        )
    };
    if error == 0 {
        Ok(())
    } else {
        Err(io::Error::from_raw_os_error(error as i32))
    }
}
