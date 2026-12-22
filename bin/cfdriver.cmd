@echo off
setlocal
set "REPO_ROOT=%~dp0.."
if not "%CFDRIVER_PYTHON%"=="" goto run
python -c "import numpy" >nul 2>nul
if %ERRORLEVEL%==0 (
    set "CFDRIVER_PYTHON=python"
    goto run
)
if exist "C:\ProgramData\anaconda3\python.exe" (
    set "CFDRIVER_PYTHON=C:\ProgramData\anaconda3\python.exe"
    goto run
)
set "CFDRIVER_PYTHON=python"
:run
"%CFDRIVER_PYTHON%" "%REPO_ROOT%\driver\v35\driver.py" %*
